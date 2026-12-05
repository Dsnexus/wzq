// 日志：有控制台时输出到控制台；打包成无窗口 exe 时同时写入临时目录的日志文件
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

let logFile = null;

export function initLog(isSea) {
  if (isSea) logFile = path.join(os.tmpdir(), 'wzq-3d.log');
}

function stamp() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

export function log(...parts) {
  const line = parts.map(String).join(' ');
  try {
    console.log(line);
  } catch {
    /* 无控制台时忽略 */
  }
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, `[${stamp()}] ${line}\n`);
  } catch {
    /* ignore */
  }
}

export function logError(err) {
  log('错误:', err?.stack || String(err));
}

/** 无控制台时，用系统对话框提示致命错误（尽力而为，失败不影响退出） */
export function showFatal(title, detail) {
  const text = String(detail ?? '').replace(/'/g, "''").slice(0, 500);
  const safeTitle = String(title).replace(/'/g, "''");
  try {
    spawn(
      'powershell',
      [
        '-NoProfile',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('${text}', '${safeTitle}', 'OK', 'Error') | Out-Null`,
      ],
      { detached: true, stdio: 'ignore', windowsHide: true },
    ).unref();
  } catch {
    /* ignore */
  }
}
