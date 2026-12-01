//! Sovereign Agency: Native HTTPS channel dispatch & sandboxed `.exe` test-driver.
//!
//! Security & lifecycle guarantees:
//! - Outbound channel dispatch checks `cloud::is_airgapped()` first, enforces
//!   strict HTTPS + SSRF + allowlist/FQDN rules (`agency_rules`), anchors
//!   `curl.exe` to System32 with `CREATE_NO_WINDOW`, and streams headers/body via
//!   `--config -` on stdin so secrets never appear on the command line.
//! - Sandboxed `.exe` test-driver verifies canonical path containment under
//!   `<temp_dir>/novaura-cybeni-native/<slug>`, verifies constant-time SHA-256
//!   before launch, clears inherited environment variables, binds the child to a
//!   Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), tracks active
//!   PIDs for `shutdown()`, bounds all I/O, and detects visible GUI windows via
//!   `EnumWindows` before cleanly terminating the process tree.

use crate::agency_rules::{
    build_agency_curl_config, clamp_test_drive_timeout_ms, is_non_public_ip, redact_url_secrets,
    sanitize_test_drive_args, validate_channel_url, validate_test_drive_exe_path,
};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_CHANNEL_REPLY_BYTES: usize = 256 * 1024;
const MAX_TEST_DRIVE_STDIN_BYTES: usize = 64 * 1024;
const MAX_TEST_DRIVE_PIPE_BYTES: usize = 256 * 1024;
const GUI_SETTLE_MS: u64 = 400;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static ACTIVE_TEST_PIDS: OnceLock<Mutex<Vec<u32>>> = OnceLock::new();

fn active_pids_mutex() -> &'static Mutex<Vec<u32>> {
    ACTIVE_TEST_PIDS.get_or_init(|| Mutex::new(Vec::new()))
}

struct PidGuard {
    pid: u32,
}

impl PidGuard {
    fn register(pid: u32) -> Self {
        if let Ok(mut guard) = active_pids_mutex().lock() {
            if !guard.contains(&pid) {
                guard.push(pid);
            }
        }
        Self { pid }
    }
}

impl Drop for PidGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = active_pids_mutex().lock() {
            guard.retain(|&p| p != self.pid);
        }
    }
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgencyDispatchRequest {
    pub url: String,
    pub method: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub timeout_secs: Option<u64>,
    #[serde(default)]
    pub allow_custom_webhook: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgencyDispatchResponse {
    pub ok: bool,
    pub status: u16,
    pub body: String,
    pub host: String,
    pub latency_ms: u64,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExeTestDriveRequest {
    pub exe_path: String,
    pub slug: String,
    pub expected_sha256: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub stdin_input: Option<String>,
    #[serde(default)]
    pub expect_gui_window: bool,
    pub timeout_ms: Option<u64>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExeTestDriveResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub gui_window_detected: bool,
    pub window_titles: Vec<String>,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
    pub sha256: String,
    pub killed_cleanly: bool,
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n...[truncated]", &s[..end])
}

fn split_curl_status(output: &str) -> Option<(u16, &str)> {
    let at = output.rfind('\n')?;
    let status = output[at + 1..].trim().parse::<u16>().ok()?;
    Some((status, &output[..at]))
}

fn resolved_curl_binary() -> PathBuf {
    #[cfg(windows)]
    {
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let anchored = PathBuf::from(&sys_root).join("System32").join("curl.exe");
        if anchored.is_file() {
            return anchored;
        }
        PathBuf::from("curl.exe")
    }
    #[cfg(not(windows))]
    {
        let anchored = PathBuf::from("/usr/bin/curl");
        if anchored.is_file() {
            return anchored;
        }
        PathBuf::from("curl")
    }
}

fn apply_no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

fn dispatch_blocking(req: AgencyDispatchRequest) -> Result<AgencyDispatchResponse, String> {
    if crate::cloud::is_airgapped() {
        return Err(
            "Outbound agency channel dispatch blocked: Strict Air-Gapped mode is active.".into(),
        );
    }
    let method = req.method.trim().to_ascii_uppercase();
    if !matches!(
        method.as_str(),
        "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
    ) {
        return Err(format!(
            "Unsupported HTTP method '{method}'; expected GET, POST, PUT, PATCH, or DELETE."
        ));
    }
    let host = validate_channel_url(&req.url, req.allow_custom_webhook)?;
    let config = build_agency_curl_config(&req.headers, req.body.as_deref())?;
    let timeout_secs = req.timeout_secs.unwrap_or(20).clamp(5, 45).to_string();

    if crate::cloud::is_airgapped() {
        return Err(
            "Outbound agency channel dispatch blocked: Strict Air-Gapped mode is active.".into(),
        );
    }

    // Resolve host once and pin the validated public IP via curl `--resolve`
    // so DNS rebinding to loopback/private/metadata IPs between check and connect is impossible.
    let addrs: Vec<SocketAddr> = (host.as_str(), 443)
        .to_socket_addrs()
        .map_err(|e| redact_url_secrets(&format!("DNS resolution failed for {host}: {e}")))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("DNS resolution returned no addresses for {host}."));
    }
    for addr in &addrs {
        if is_non_public_ip(addr.ip()) {
            return Err(format!(
                "Blocked non-public resolved IP {} for host {host}.",
                addr.ip()
            ));
        }
    }
    let pinned_ip = addrs
        .iter()
        .find(|a| a.is_ipv4())
        .unwrap_or(&addrs[0])
        .ip();
    let resolve_pin = match pinned_ip {
        IpAddr::V4(v4) => format!("{host}:443:{v4}"),
        IpAddr::V6(v6) => format!("{host}:443:[{v6}]"),
    };

    let curl_bin = resolved_curl_binary();
    let mut cmd = Command::new(&curl_bin);
    apply_no_window(&mut cmd);
    cmd.args([
        "-sS",
        "--globoff",
        "--proto",
        "=https",
        "--max-redirs",
        "0",
        "--max-filesize",
        "4194304",
        "--connect-timeout",
        "15",
        "--max-time",
        &timeout_secs,
        "--resolve",
        &resolve_pin,
        "-X",
        &method,
        "-w",
        "\n%{http_code}",
        "--config",
        "-",
    ])
    .arg(&req.url)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let started = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| redact_url_secrets(&format!("Failed to start channel relay curl process: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        if let Err(e) = stdin.write_all(config.as_bytes()) {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            return Err(redact_url_secrets(&format!(
                "Failed writing curl config to stdin: {e}"
            )));
        }
    }

    let out = child
        .wait_with_output()
        .map_err(|e| redact_url_secrets(&format!("Channel relay curl process failed: {e}")))?;
    let latency_ms = started.elapsed().as_millis() as u64;

    let text = String::from_utf8_lossy(&out.stdout);
    match split_curl_status(&text) {
        Some((status, body)) if status > 0 => Ok(AgencyDispatchResponse {
            ok: (200..400).contains(&status),
            status,
            body: truncate_utf8(body, MAX_CHANNEL_REPLY_BYTES),
            host,
            latency_ms,
        }),
        _ => {
            let err = String::from_utf8_lossy(&out.stderr);
            Err(redact_url_secrets(&format!(
                "Channel dispatch failed: {}",
                err.trim()
            )))
        }
    }
}

#[tauri::command]
pub async fn agency_channel_dispatch(
    req: AgencyDispatchRequest,
) -> Result<AgencyDispatchResponse, String> {
    if crate::cloud::is_airgapped() {
        return Err(
            "Outbound agency channel dispatch blocked: Strict Air-Gapped mode is active.".into(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || dispatch_blocking(req))
        .await
        .map_err(|e| format!("Agency channel dispatch task failed: {e}"))?
}

#[cfg(windows)]
struct JobGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl JobGuard {
    fn create_and_assign(child: &Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set_ok = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if set_ok == 0 {
            unsafe { CloseHandle(job) };
            return None;
        }
        let proc_handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
        let assigned = unsafe { AssignProcessToJobObject(job, proc_handle) };
        if assigned == 0 {
            unsafe { CloseHandle(job) };
            return None;
        }
        Some(Self { handle: job })
    }

    fn terminate(&self) -> bool {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe { TerminateJobObject(self.handle, 1) != 0 }
    }
}

#[cfg(windows)]
impl Drop for JobGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        if !self.handle.is_null() {
            unsafe { CloseHandle(self.handle) };
        }
    }
}

#[cfg(not(windows))]
struct JobGuard;

#[cfg(not(windows))]
impl JobGuard {
    fn create_and_assign(_child: &Child) -> Option<Self> {
        None
    }

    fn terminate(&self) -> bool {
        false
    }
}

#[cfg(windows)]
fn taskkill_pid_tree(pid: u32) -> bool {
    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let taskkill = PathBuf::from(&sys_root).join("System32").join("taskkill.exe");
    let mut cmd = if taskkill.is_file() {
        Command::new(taskkill)
    } else {
        Command::new("taskkill.exe")
    };
    apply_no_window(&mut cmd);
    cmd.args(["/F", "/T", "/PID", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn taskkill_pid_tree(_pid: u32) -> bool {
    false
}

fn terminate_process_tree(job: Option<&JobGuard>, child: &mut Child) -> bool {
    let mut killed = false;
    if let Some(j) = job {
        if j.terminate() {
            killed = true;
        }
    }
    if !killed {
        let pid = child.id();
        if taskkill_pid_tree(pid) {
            killed = true;
        }
    }
    if child.kill().is_ok() {
        killed = true;
    }
    killed
}

#[cfg(windows)]
fn collect_visible_windows_for_pid(target_pid: u32) -> Vec<String> {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    };

    struct SearchState {
        target_pid: u32,
        titles: Vec<String>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
        if lparam == 0 {
            return 1;
        }
        let state = unsafe { &mut *(lparam as *mut SearchState) };
        let mut win_pid: u32 = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut win_pid) };
        if win_pid == state.target_pid && unsafe { IsWindowVisible(hwnd) } != 0 {
            let mut buf = [0u16; 256];
            let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
            if len > 0 {
                let title = String::from_utf16_lossy(&buf[..len as usize])
                    .trim()
                    .to_string();
                if !title.is_empty() && state.titles.len() < 32 {
                    state.titles.push(title);
                }
            }
        }
        1
    }

    let mut state = SearchState {
        target_pid,
        titles: Vec::new(),
    };
    unsafe {
        EnumWindows(Some(enum_proc), (&mut state as *mut SearchState) as LPARAM);
    }
    state.titles
}

#[cfg(not(windows))]
fn collect_visible_windows_for_pid(_target_pid: u32) -> Vec<String> {
    Vec::new()
}

fn spawn_bounded_reader<R: Read + Send + 'static>(
    pipe: Option<R>,
    cap: usize,
) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let Some(mut reader) = pipe else {
            return String::new();
        };
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        let mut truncated = false;
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if buf.len() < cap {
                        let take = (cap - buf.len()).min(n);
                        buf.extend_from_slice(&chunk[..take]);
                        if take < n {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
            }
        }
        let mut text = String::from_utf8_lossy(&buf).into_owned();
        if truncated {
            text.push_str("\n...[truncated]");
        }
        text
    })
}

fn configure_sandbox_env(cmd: &mut Command) {
    cmd.env_clear();
    #[cfg(windows)]
    {
        for key in ["SYSTEMROOT", "TEMP", "TMP", "WINDIR", "COMSPEC"] {
            if let Some(val) = std::env::var_os(key) {
                cmd.env(key, val);
            }
        }
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let mut path_entries = vec![
            PathBuf::from(&sys_root).join("System32"),
            PathBuf::from(&sys_root),
        ];
        let dotnet_dir = PathBuf::from(r"C:\Program Files\dotnet");
        if dotnet_dir.is_dir() {
            path_entries.push(dotnet_dir);
        }
        if let Ok(joined) = std::env::join_paths(path_entries) {
            cmd.env("PATH", joined);
        }
    }
    #[cfg(not(windows))]
    {
        cmd.env("PATH", "/usr/bin:/bin");
        if let Some(val) = std::env::var_os("HOME") {
            cmd.env("HOME", val);
        }
    }
}

fn slice_capped_bytes(input: &str, max_bytes: usize) -> &[u8] {
    if input.len() <= max_bytes {
        return input.as_bytes();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].as_bytes()
}

fn test_drive_blocking(req: ExeTestDriveRequest) -> Result<ExeTestDriveResult, String> {
    let args = sanitize_test_drive_args(&req.args)?;
    let timeout_ms = clamp_test_drive_timeout_ms(req.timeout_ms);
    let canon_exe = validate_test_drive_exe_path(&req.exe_path, &req.slug, &req.expected_sha256)?;
    let verified_sha256 = req.expected_sha256.trim().to_ascii_lowercase();
    let exe_parent = canon_exe
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();

    let mut cmd = Command::new(&canon_exe);
    cmd.args(&args);
    cmd.current_dir(&exe_parent);
    configure_sandbox_env(&mut cmd);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !req.expect_gui_window {
        apply_no_window(&mut cmd);
    }

    let started = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed launching sandboxed executable: {e}"))?;

    let pid = child.id();
    let _pid_guard = PidGuard::register(pid);
    let job = JobGuard::create_and_assign(&child);

    let stdout_thread = spawn_bounded_reader(child.stdout.take(), MAX_TEST_DRIVE_PIPE_BYTES);
    let stderr_thread = spawn_bounded_reader(child.stderr.take(), MAX_TEST_DRIVE_PIPE_BYTES);

    if let Some(mut stdin_pipe) = child.stdin.take() {
        if let Some(input) = req.stdin_input.as_deref() {
            let bytes = slice_capped_bytes(input, MAX_TEST_DRIVE_STDIN_BYTES);
            let _ = stdin_pipe.write_all(bytes);
        }
    }

    let deadline = started + Duration::from_millis(timeout_ms);
    let settle_elapsed = Duration::from_millis(GUI_SETTLE_MS);
    let mut exit_code: Option<i32> = None;
    let mut timed_out = false;
    let mut gui_window_detected = false;
    let mut window_titles: Vec<String> = Vec::new();
    let mut killed_cleanly = false;

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => {
                if req.expect_gui_window && started.elapsed() >= settle_elapsed {
                    let titles = collect_visible_windows_for_pid(pid);
                    if !titles.is_empty() {
                        gui_window_detected = true;
                        window_titles = titles;
                        killed_cleanly = terminate_process_tree(job.as_ref(), &mut child);
                        let _ = child.wait();
                        break;
                    }
                }
                if Instant::now() >= deadline {
                    timed_out = true;
                    killed_cleanly = terminate_process_tree(job.as_ref(), &mut child);
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                let _ = terminate_process_tree(job.as_ref(), &mut child);
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err(format!("Failed monitoring test-drive process: {e}"));
            }
        }
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();

    let ok = if req.expect_gui_window {
        gui_window_detected && !timed_out
    } else {
        !timed_out && exit_code == Some(0)
    };

    Ok(ExeTestDriveResult {
        ok,
        exit_code,
        timed_out,
        gui_window_detected,
        window_titles,
        stdout,
        stderr,
        duration_ms,
        sha256: verified_sha256,
        killed_cleanly,
    })
}

#[tauri::command]
pub async fn agency_test_drive_exe(
    req: ExeTestDriveRequest,
) -> Result<ExeTestDriveResult, String> {
    tauri::async_runtime::spawn_blocking(move || test_drive_blocking(req))
        .await
        .map_err(|e| format!("Sandboxed test-drive task failed: {e}"))?
}

/// Terminates any lingering sandboxed test-drive process trees on app exit.
pub fn shutdown() {
    let pids: Vec<u32> = match active_pids_mutex().lock() {
        Ok(mut guard) => std::mem::take(&mut *guard),
        Err(poisoned) => {
            let mut guard = poisoned.into_inner();
            std::mem::take(&mut *guard)
        }
    };
    for pid in pids {
        let _ = taskkill_pid_tree(pid);
    }
}
