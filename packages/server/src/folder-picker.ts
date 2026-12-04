import { spawn } from 'node:child_process';

export interface PickFolderOptions {
  title?: string;
  initialPath?: string;
}

const WINDOWS_FOLDER_PICKER_SCRIPT = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class WhiteboardFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialog {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr hwndOwner);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid bhid, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem ppv);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  public static string Pick(string title, string initialDir) {
    var dialog = (IFileOpenDialog)new FileOpenDialog();
    IShellItem folder = null;
    IShellItem item = null;
    try {
      uint options;
      dialog.GetOptions(out options);
      dialog.SetOptions(options | 0x20u | 0x40u | 0x800u | 0x8u);
      if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
      if (!string.IsNullOrEmpty(initialDir) && System.IO.Directory.Exists(initialDir)) {
        Guid iid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
        if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, iid, out folder) == 0 && folder != null) {
          dialog.SetFolder(folder);
        }
      }
      int hr = dialog.Show(GetForegroundWindow());
      if (hr != 0) return null;
      dialog.GetResult(out item);
      string path;
      item.GetDisplayName(0x80058000u, out path);
      return path;
    } finally {
      if (item != null) Marshal.ReleaseComObject(item);
      if (folder != null) Marshal.ReleaseComObject(folder);
      Marshal.ReleaseComObject(dialog);
    }
  }
}
"@
$picked = [WhiteboardFolderPicker]::Pick($env:WB_PICK_TITLE, $env:WB_PICK_INITIAL_DIR)
if ($picked) { [Console]::Out.Write($picked) }
`.trim();

function runCommandCapture(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8').trim(),
        stderr: Buffer.concat(err).toString('utf8').trim(),
      });
    });
  });
}

export async function pickNativeFolder(
  options: PickFolderOptions = {},
): Promise<string | null> {
  const title = options.title?.trim() || '选择项目文件夹';
  const initialPath = options.initialPath?.trim() || '';

  if (process.platform === 'win32') {
    const res = await runCommandCapture(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_FOLDER_PICKER_SCRIPT],
      {
        WB_PICK_TITLE: title,
        WB_PICK_INITIAL_DIR: initialPath,
      },
    );
    if (res.code !== 0) {
      throw new Error(res.stderr || '无法打开系统文件夹选择器');
    }
    return res.stdout || null;
  }

  if (process.platform === 'darwin') {
    const script = initialPath
      ? `POSIX path of (choose folder with prompt ${JSON.stringify(title)} default location POSIX file ${JSON.stringify(initialPath)})`
      : `POSIX path of (choose folder with prompt ${JSON.stringify(title)})`;
    const res = await runCommandCapture('osascript', ['-e', script]);
    if (res.code !== 0) {
      if (/User canceled|(-128)/i.test(res.stderr)) return null;
      throw new Error(res.stderr || '无法打开系统文件夹选择器');
    }
    return res.stdout.replace(/\/+$/, '') || null;
  }

  // Linux fallback: zenity -> kdialog
  try {
    const args = ['--file-selection', '--directory', `--title=${title}`];
    if (initialPath) args.push(`--filename=${initialPath.replace(/\/?$/, '/')}`);
    const res = await runCommandCapture('zenity', args);
    if (res.code === 1) return null;
    if (res.code === 0) return res.stdout || null;
  } catch {
    // Fall through to kdialog
  }
  try {
    const args = ['--getexistingdirectory', initialPath || process.cwd(), '--title', title];
    const res = await runCommandCapture('kdialog', args);
    if (res.code === 1) return null;
    if (res.code === 0) return res.stdout || null;
  } catch {
    // Fall through
  }
  throw new Error('当前系统未找到可用的原生文件夹选择器，请直接输入路径');
}
