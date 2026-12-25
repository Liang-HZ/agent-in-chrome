// 目录打 zip 的平台收口（打包脚本共用：pack-store / pack-crx）。
//
// POSIX 用 /usr/bin/zip：-X 去掉扩展属性，产物干净可复现。
// Windows 没有 zip 二进制，用系统自带的 bsdtar（%SystemRoot%\System32\tar.exe，
// -a 按输出扩展名选 zip 格式，条目名一律正斜杠）。两条硬约束：
//   · 不能抓 PATH 上的 tar——Git for Windows 装的 GNU tar 排在前面，而 GNU tar
//     根本不会写 zip；
//   · 不能把 `.` 当归档对象——bsdtar 会给每条带上 `./` 前缀（manifest 就不在
//     zip 根了），还会把正在写出的 out.zip 自己收进去。所以按 readdirSync
//     显式列条目（含 dotfile；readdirSync 本来就列）。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function zipDir(outFile, { cwd }) {
  if (process.platform === "win32") {
    const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    const entries = fs.readdirSync(cwd).filter((n) => path.join(cwd, n) !== outFile);
    execFileSync(tar, ["-a", "-c", "-f", outFile, ...entries], { cwd, stdio: "pipe" });
    return;
  }
  execFileSync("/usr/bin/zip", ["-r", "-X", "-q", outFile, "."], { cwd, stdio: "pipe" });
}
