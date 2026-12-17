import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function findWindowsAppBrowser() {
  if (process.platform !== "win32") return null;
  const local = process.env.LOCALAPPDATA || "";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const candidates = [
    path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export function launchAppWindow(url) {
  const exe = findWindowsAppBrowser();
  if (!exe) return { launched: false, browserProfileDir: null };
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "itp-appwin-"));
  const child = spawn(
    exe,
    [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-sync",
      "--window-size=1040,720",
    ],
    { detached: true, stdio: "ignore" }
  );
  child.unref();
  return { launched: true, browserProfileDir: profileDir, browserExe: exe };
}

export function openDefaultBrowser(url) {
  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/c", "start", "", url], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return { launched: true };
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [url], { detached: true, stdio: "ignore" });
  child.unref();
  return { launched: true };
}

export function openWindowsFilePicker() {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") {
      return reject(new Error("Hộp thoại chọn file chỉ hỗ trợ trực tiếp trên Windows"));
    }
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$f = New-Object System.Windows.Forms.Form;",
      "$f.TopMost = $true; $f.StartPosition = 'CenterScreen';",
      "$d = New-Object System.Windows.Forms.OpenFileDialog;",
      "$d.Title = 'Chon file gui qua ITP';",
      "$d.Multiselect = $false;",
      "if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName };",
      "$f.Dispose();",
    ].join(" ");
    const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", ps], { windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.once("exit", (code) => {
      if (code !== 0 && err.trim()) return reject(new Error(err.trim()));
      const picked = out.trim();
      resolve(picked || null);
    });
  });
}

export function revealInExplorer(absPath) {
  if (process.platform === "win32") {
    spawn("explorer.exe", [`/select,${absPath}`], { detached: true, stdio: "ignore" }).unref();
  }
}
