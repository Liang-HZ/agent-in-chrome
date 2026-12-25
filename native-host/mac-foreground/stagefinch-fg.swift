// stagefinch-fg —— 「本机侧因果归还前台」的观测/执行 helper（只在 macOS 上存在）。
//
// 为什么需要它：页面自开的新页（target=_blank / window.open / 表单 target / 中键 /
// Cmd 点击）会让 Chrome 把**整个 app** 提到前台。那一行在 Chromium 浏览器进程里写死
// （BrowserWebContentsDelegate::AddNewContents 无条件 window_action = kShowWindow），
// 扩展和 CDP 都够不着。唯一还能做的事是：抢走之后当场还回去。
//
// ## 这里一个字都不认「Chrome」
//
// 判据全是因果，没有 bundle id 名单：
//   · 武装（arm）时记下**此刻的前台 app**（armBase）——这是「动作发生时用户在哪」；
//   · 武装期内前台**变成了别的 app**，记一笔「被抢」（stealer + 时刻）；
//   · 再收到一条 confirm（扩展在 onCreated 里凭因果认领了这一动作引出的新页）
//     才真的 activate(armBase) 还回去。
// 于是 Chrome / Chromium / Chrome for Testing / 将来任何浏览器走的都是同一条，
// 「用户本来就在 Chrome 里」也不用特判：那时 armBase 就是 Chrome，没有别的 app 被
// 激活，什么都不会发生。
//
// ## 失败方向：宁可不还，也不硬拽
//   · 只武装、没 confirm      → 不还（用户自己点 Dock 切过去的不能被拽走）
//   · confirm 迟到超过窗口     → 不还
//   · 武装已过期              → 不还
//   · armBase 进程已退出       → 不还
//   · 此刻前台已经不是抢走它的那个 app（用户在这几十毫秒里又自己切了）→ 不还
//
// ## 协议（stdin 每行一条命令，stdout 每行一条 JSON 事件）
//   arm <ttlMs>   武装；ttl 到期自动解除
//   confirm       结果因到达
//   disarm        主动解除
//   ping          → {"t":"pong"}
// stdin 到 EOF（父进程退出）就自杀，不留孤儿。
//
// 已知边界（详见 docs/ARCHITECTURE.md「前台保护」一节）：用户停在**原生全屏
// Space** 时，activate() 只还 app 焦点，不回滚 Space —— 屏幕上仍然是浏览器那个 Space。
// 不去修：把 Space 切回来正是项目铁律禁止的「跨 Space 拽用户」，而且要付第二次动画。

import AppKit
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

/// 「被抢」到「确认」允许隔多久。真机上新页出生（抢前台）与扩展认领（confirm）
/// 差的是毫秒级；这个数只是放弃线。放大它会拉长一段误伤窗口：用户自己在武装期里
/// 点 Dock 切走，紧接着来一条无关的 confirm，就会被判成「我们抢的」。
let CONFIRM_WINDOW_MS = 600.0

func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }
func esc(_ s: String) -> String {
  s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
}
func emit(_ fields: [(String, String)]) {
  let body = fields.map { "\"\($0.0)\":\($0.1)" }.joined(separator: ",")
  print("{\(body)}")
}
func str(_ s: String?) -> String { s == nil ? "null" : "\"\(esc(s!))\"" }
func num(_ d: Double) -> String { String(Int(d.rounded())) }

final class Guard: NSObject {
  var front: NSRunningApplication? = NSWorkspace.shared.frontmostApplication
  var armBase: NSRunningApplication?
  var armUntil: Double = 0
  var stealer: NSRunningApplication?
  var stealAt: Double = 0

  @objc func onActivate(_ n: Notification) {
    let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
    front = app
    let t = nowMs()
    guard t <= armUntil, let base = armBase, let app else { return }
    if app.processIdentifier == base.processIdentifier {
      // 回到武装时那个 app 了（我们还回去的那一下也走这里）：这一笔销掉
      stealer = nil
      stealAt = 0
      return
    }
    stealer = app
    stealAt = t
    emit([("t", "\"steal\""), ("ms", num(t)), ("to", str(app.bundleIdentifier ?? app.localizedName))])
  }

  func arm(_ ttlMs: Double) {
    let t = nowMs()
    let nextUntil = t + ttlMs
    // 并发保护：若仍处于武装期且刚刚记录了一笔待确认的「被抢」（例如 Profile A 刚弹出新页抢走前台、
    // 它的 foreground-restore 还在路上，同时 Profile B 发来一次新工具调用触发 arm），
    // 只顺延 armUntil，绝不覆盖 armBase 或清零 stealer/stealAt，防止丢失对用户的归还。
    if t <= armUntil, stealAt > 0, (t - stealAt) <= CONFIRM_WINDOW_MS {
      armUntil = max(armUntil, nextUntil)
      emit([("t", "\"armed\""), ("ms", num(t)), ("base", str(armBase?.bundleIdentifier ?? armBase?.localizedName)), ("until", num(armUntil)), ("preserved", "true")])
      return
    }
    armUntil = nextUntil
    armBase = front
    // 重新武装 = 新的一次动作，上一笔「被抢」不再作数（它属于上一个动作窗）
    stealer = nil
    stealAt = 0
    emit([("t", "\"armed\""), ("ms", num(t)), ("base", str(armBase?.bundleIdentifier ?? armBase?.localizedName)), ("until", num(armUntil))])
  }

  func disarm() {
    armUntil = 0
    armBase = nil
    stealer = nil
    stealAt = 0
    emit([("t", "\"disarmed\""), ("ms", num(nowMs()))])
  }

  func confirm() {
    let t = nowMs()
    func skip(_ why: String) { emit([("t", "\"skip\""), ("ms", num(t)), ("why", "\"\(why)\"")]) }
    if t > armUntil { return skip("not-armed") }
    guard let base = armBase else { return skip("no-base") }
    if stealAt == 0 { return skip("no-steal") }
    if t - stealAt > CONFIRM_WINDOW_MS { return skip("late") }
    if base.isTerminated { return skip("base-gone") }
    // 用户在这几十毫秒里又自己切到了第三个 app：那是他的选择，不许拽
    if let f = front, let s = stealer, f.processIdentifier != s.processIdentifier { return skip("moved") }
    let ok = base.activate(options: [])
    emit([
      ("t", "\"restore\""), ("ms", num(t)), ("to", str(base.bundleIdentifier ?? base.localizedName)),
      ("ok", ok ? "true" : "false"), ("stealMs", num(stealAt)), ("exposureMs", num(t - stealAt)),
    ])
    stealAt = 0
    stealer = nil
  }
}

let g = Guard()
NSWorkspace.shared.notificationCenter.addObserver(
  g, selector: #selector(Guard.onActivate(_:)),
  name: NSWorkspace.didActivateApplicationNotification, object: nil)

var inbuf = ""
FileHandle.standardInput.readabilityHandler = { fh in
  let d = fh.availableData
  if d.isEmpty { exit(0) }  // 父进程没了
  inbuf += String(decoding: d, as: UTF8.self)
  while let i = inbuf.firstIndex(of: "\n") {
    let line = String(inbuf[inbuf.startIndex..<i]).trimmingCharacters(in: .whitespaces)
    inbuf = String(inbuf[inbuf.index(after: i)...])
    let parts = line.split(separator: " ").map(String.init)
    guard let cmd = parts.first else { continue }
    // AppKit 的状态只在主线程上碰
    DispatchQueue.main.async {
      switch cmd {
      case "arm": g.arm(parts.count > 1 ? (Double(parts[1]) ?? 5000) : 5000)
      case "confirm": g.confirm()
      case "disarm": g.disarm()
      case "ping": emit([("t", "\"pong\""), ("ms", num(nowMs()))])
      case "quit": exit(0)
      default: break
      }
    }
  }
}

emit([("t", "\"ready\""), ("ms", num(nowMs())), ("front", str(g.front?.bundleIdentifier ?? g.front?.localizedName)), ("pid", String(ProcessInfo.processInfo.processIdentifier))])
RunLoop.main.run()
