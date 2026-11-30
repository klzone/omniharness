"""引擎进程所有权登记与进程组回收（OD-ARCH-074）。

唯一事实源是引擎状态目录下的 ``owner.json``。它只记录本机进程身份，不含
任何凭证、会话内容或用户数据。回收前必须同时核验：

  * 记录里的 pid 仍存活，且 /proc/<pid>/stat 的进程组号与记录一致；
  * 命令行与记录完全一致（防同机 pid 复用）；
  * boot_id 与当前内核一致（防跨重启 pid 复用）；
  * 进程组的每个成员都是 OmniDesk 引擎或它启动的 node DSH。

任何一项不满足都不杀进程：只清理已经死掉的登记，或拒绝启动并给出原因。
本模块只依赖 Python 标准库。
"""

# 进程的读取方式按平台分流（OD-ARCH-133）：Linux 读 procfs，macOS 没有 procfs，
# 改用 ps / sysctl 的等价输出。判定条件在上层保持完全一致。

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Iterable, Optional

OWNER_FILENAME = "owner.json"
_BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id"
_DARWIN = sys.platform == "darwin"
_WINDOWS = sys.platform == "win32"


class OwnerConflict(RuntimeError):
    """同一数据根已有活跃引擎，或登记无法安全核验。"""


@dataclass
class OwnerRecord:
    pid: int
    pgid: int
    host_pid: int
    boot_id: str
    channel: str
    started_at: float
    cmdline: list[str] = field(default_factory=list)
    state_dir: str = ""
    #: 引擎拉起的 DSH 子进程（独立进程组）。崩溃后按它回收整棵子树。
    child_pid: int = 0
    child_pgid: int = 0

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class OwnerInspection:
    #: none | active_engine | orphan_group | pid_reused | unknown_live | invalid
    status: str
    record: Optional[OwnerRecord] = None
    reason: str = ""
    group_members: tuple[tuple[int, tuple[str, ...]], ...] = ()

    @property
    def file_present(self) -> bool:
        return self.status not in ("none",)


def boot_id() -> str:
    if _DARWIN:
        return _darwin_boot_id()
    try:
        return Path(_BOOT_ID_PATH).read_text(encoding="ascii").strip()
    except OSError:
        return ""


def _run_ps(args: list[str]) -> str:
    """跑一次 ps 并取 stdout；任何失败都当作「查不到」。"""
    try:
        out = subprocess.run(
            ["/bin/ps", *args],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    if out.returncode != 0:
        return ""
    return out.stdout


def _darwin_boot_id() -> str:
    """kern.boottime 形如 { sec = 1793505130, usec = 109931 } Sun Nov  1 ..."""
    try:
        out = subprocess.run(
            ["/usr/sbin/sysctl", "-n", "kern.boottime"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    if out.returncode != 0:
        return ""
    text = out.stdout
    at = text.find("sec")
    if at < 0:
        return ""
    rest = text[at + 3 :]
    eq = rest.find("=")
    if eq < 0:
        return ""
    digits = ""
    for ch in rest[eq + 1 :].lstrip():
        if not ch.isdigit():
            break
        digits += ch
    return "darwin:" + digits if digits else ""


def _darwin_stat(pid: int) -> Optional[tuple[str, int]]:
    if pid <= 0:
        return None
    for line in _run_ps(["-p", str(pid), "-o", "stat=,pgid="]).splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        try:
            return parts[0][0], int(parts[1])
        except (IndexError, ValueError):
            continue
    return None


def _darwin_cmdline(pid: int) -> list[str]:
    if pid <= 0:
        return []
    for line in _run_ps(["-ww", "-p", str(pid), "-o", "args="]).splitlines():
        if line.strip():
            return line.split()
    return []


def _darwin_group_members(pgid: int) -> list[tuple[int, list[str]]]:
    """一次 ps 取全表，再按 pgid 过滤；僵尸不计入。"""
    members: list[tuple[int, list[str]]] = []
    text = _run_ps(["-A", "-ww", "-o", "pid=,pgid=,stat=,args="])
    for line in text.splitlines():
        parts = line.split(None, 3)
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[0])
            row_pgid = int(parts[1])
        except ValueError:
            continue
        if row_pgid != pgid or not parts[2] or parts[2][0] == "Z":
            continue
        cmd = parts[3].split() if len(parts) > 3 else []
        members.append((pid, cmd))
    return members


def owner_path(state_dir: str | os.PathLike[str]) -> Path:
    return Path(state_dir) / OWNER_FILENAME


def _proc_stat(pid: int) -> Optional[tuple[str, int]]:
    """返回 (进程状态, 进程组号)；进程不存在或不可读时返回 None。"""
    if _WINDOWS:
        return ("R", 0) if _windows_alive(pid) else None
    if _DARWIN:
        return _darwin_stat(pid)
    try:
        raw = Path("/proc/%d/stat" % pid).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    # comm 可能包含空格与括号，必须从最后一个 ')' 之后切分。
    end = raw.rfind(")")
    if end < 0:
        return None
    fields = raw[end + 2 :].split()
    if len(fields) < 3:
        return None
    try:
        return fields[0], int(fields[2])
    except ValueError:
        return None


def _proc_cmdline(pid: int) -> list[str]:
    if _WINDOWS:
        return _windows_cmdline(pid)
    if _DARWIN:
        return _darwin_cmdline(pid)
    try:
        raw = Path("/proc/%d/cmdline" % pid).read_bytes()
    except OSError:
        return []
    return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]


def is_alive(pid: int) -> bool:
    stat = _proc_stat(pid)
    return stat is not None and stat[0] != "Z"


def is_engine_cmdline(cmdline: Iterable[str]) -> bool:
    args = list(cmdline)
    if any("omnidesk_engine" in arg for arg in args):
        return True
    exe = args[0].rsplit("/", 1)[-1] if args else ""
    # OD-PROC-149b：DSH 子进程用 --require shim 把标题改成 omnidesk-dsh，
    # setproctitle 会整段重写 argv——之后 ps 里只剩这个名字。必须认它，
    # 否则孤儿组永远无法通过身份核验、卡死同数据根的回收。
    if exe == "omnidesk-dsh":
        return True
    return exe.startswith("node") and any(arg.endswith("bin.js") for arg in args[1:])


def _is_omnidesk_host_cmdline(cmdline: Iterable[str]) -> bool:
    """登记里的宿主 pid 是否真是本产品的宿主进程（防 pid 复用误判）。"""
    args = list(cmdline)
    if not args:
        return False
    joined = " ".join(args)
    if "omnidesk" in joined.lower():
        return True
    exe = args[0].rsplit("/", 1)[-1] if args else ""
    return exe.startswith("omnidesk-")


def group_members(pgid: int) -> list[tuple[int, list[str]]]:
    if pgid <= 1:
        return []
    if _WINDOWS:
        return [(pgid, _windows_cmdline(pgid))] if is_alive(pgid) else []
    if _DARWIN:
        return _darwin_group_members(pgid)
    members: list[tuple[int, list[str]]] = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        return members
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        stat = _proc_stat(pid)
        if stat is None or stat[0] == "Z" or stat[1] != pgid:
            continue
        members.append((pid, _proc_cmdline(pid)))
    return members


def group_is_ours(pgid: int) -> bool:
    members = group_members(pgid)
    return bool(members) and all(is_engine_cmdline(cmd) for _, cmd in members)


def child_group_is_ours(pid: int, pgid: int) -> bool:
    """子进程组的可信判据：组长就是当初由本引擎亲手拉起、独占会话的那个 pid。"""
    if pid <= 1 or pgid != pid:
        return False
    stat = _proc_stat(pid)
    if stat is None or stat[0] == "Z" or stat[1] != pgid:
        return False
    return is_engine_cmdline(_proc_cmdline(pid))


def _windows_image(pid: int) -> str:
    """Windows 镜像名（小写 basename）。查不到时返回空串。"""
    if pid <= 0:
        return ""
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "PID eq %d" % pid, "/FO", "CSV", "/NH"],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    for line in out.stdout.splitlines():
        match = re.match(r'^"([^"]+)","(\d+)"', line.strip())
        if match and int(match.group(2)) == pid:
            return match.group(1).lower()
    return ""


def _windows_alive(pid: int) -> bool:
    return bool(_windows_image(pid))


def _windows_cmdline(pid: int) -> list[str]:
    """取命令行仅用于身份核验；本进程直接读 sys.argv，避免拉起 PowerShell。"""
    if pid <= 0:
        return []
    if pid == os.getpid():
        return [sys.executable or "python", *sys.argv]
    script = (
        "$p = Get-CimInstance Win32_Process -Filter \"ProcessId=%d\" "
        "-ErrorAction SilentlyContinue; if ($p -and $p.CommandLine) { $p.CommandLine }"
    ) % pid
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    line = out.stdout.strip().splitlines()
    return line[0].split() if line else []


def read_owner(state_dir: str | os.PathLike[str]) -> Optional[OwnerRecord]:
    path = owner_path(state_dir)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    try:
        cmdline = data.get("cmdline") or []
        if not isinstance(cmdline, list) or not all(isinstance(x, str) for x in cmdline):
            return None
        return OwnerRecord(
            pid=int(data["pid"]),
            pgid=int(data["pgid"]),
            host_pid=int(data.get("host_pid") or 0),
            boot_id=str(data.get("boot_id") or ""),
            channel=str(data.get("channel") or ""),
            started_at=float(data.get("started_at") or 0.0),
            cmdline=cmdline,
            state_dir=str(data.get("state_dir") or ""),
            child_pid=int(data.get("child_pid") or 0),
            child_pgid=int(data.get("child_pgid") or 0),
        )
    except (KeyError, TypeError, ValueError):
        return None


def _inspect_owner_windows(record: OwnerRecord) -> OwnerInspection:
    """Windows 核验：没有 /proc，用镜像名 + 登记 pid 判定，不猜命令行。"""
    if is_alive(record.pid):
        image = _windows_image(record.pid)
        if image in ("omnidesk-python.exe", "python.exe", "pythonw.exe"):
            return OwnerInspection(
                "active_engine", record, "登记进程仍存活且镜像名一致", ()
            )
        return OwnerInspection(
            "unknown_live",
            record,
            "登记进程存活但镜像名不是引擎；拒绝启动，不杀进程",
            (),
        )
    if record.child_pid > 1 and is_alive(record.child_pid):
        image = _windows_image(record.child_pid)
        if image in ("omnidesk-node.exe", "node.exe"):
            return OwnerInspection(
                "orphan_group", record, "引擎已退出，DSH 子进程仍在运行",
                ((record.child_pid, ()),),
            )
        return OwnerInspection(
            "unknown_live",
            record,
            "子进程存活但镜像名不是 DSH node；拒绝回收",
            ((record.child_pid, ()),),
        )
    return OwnerInspection("pid_reused", record, "登记进程与 DSH 子进程均已退出", ())


def inspect_owner(state_dir: str | os.PathLike[str]) -> OwnerInspection:
    path = owner_path(state_dir)
    if not path.exists():
        return OwnerInspection("none")
    record = read_owner(state_dir)
    if record is None:
        return OwnerInspection("invalid", reason="owner.json 无法解析")
    if _WINDOWS:
        return _inspect_owner_windows(record)

    members = tuple((pid, tuple(cmd)) for pid, cmd in group_members(record.pgid))
    current_boot = boot_id()

    if is_alive(record.pid):
        stat = _proc_stat(record.pid)
        actual_cmd = _proc_cmdline(record.pid)
        exact = (
            stat is not None
            and stat[1] == record.pgid
            and actual_cmd == record.cmdline
            and bool(current_boot)
            and record.boot_id == current_boot
        )
        if exact:
            return OwnerInspection("active_engine", record, "登记进程仍存活且身份一致", members)
        if is_engine_cmdline(actual_cmd) or any(is_engine_cmdline(c) for _, c in members):
            return OwnerInspection(
                "unknown_live",
                record,
                "同数据根存在无法核验身份的引擎进程；拒绝启动，不杀进程",
                members,
            )
        return OwnerInspection("pid_reused", record, "pid 已被无关进程复用", members)

    # 引擎已退出：只有同一 boot 且组里全是我们的进程时才可回收。
    if record.boot_id == current_boot:
        child = tuple(
            (pid, tuple(cmd))
            for pid, cmd in group_members(record.child_pgid)
        ) if record.child_pgid > 1 and record.child_pgid != record.pgid else ()
        if members or child:
            if all(is_engine_cmdline(cmd) for _, cmd in members + child):
                return OwnerInspection(
                    "orphan_group",
                    record,
                    "引擎已退出，进程组仍有遗留子进程",
                    members + child,
                )
            return OwnerInspection(
                "unknown_live",
                record,
                "进程组包含非 OmniDesk 进程；拒绝回收",
                members + child,
            )
    return OwnerInspection("pid_reused", record, "登记所属的内核启动已结束", members)


def ensure_process_group() -> None:
    """让本进程成为会话/进程组组长；已是组长时保持不变。"""
    if os.name != "posix":
        return
    try:
        if os.getpgrp() != os.getpid():
            os.setsid()
    except OSError:
        # 已是非会话首进程的组长：保持现状，绝不再 setsid（会失败）。
        pass


def current_pgid() -> int:
    """当前进程组号；Windows 没有 POSIX 进程组，返回 0 表示「无组可回收」。

    Windows 的整棵进程树由宿主的 Job Object 负责回收，宿主不得把 0 当作真实组号。
    """
    if os.name != "posix":
        return 0
    try:
        return os.getpgrp()
    except (AttributeError, OSError):
        return 0


def _write_record(state_dir: Path, record: OwnerRecord) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    path = owner_path(state_dir)
    tmp = state_dir / (OWNER_FILENAME + ".tmp")
    data = json.dumps(record.to_dict(), ensure_ascii=False, indent=2)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def claim_ownership(state_dir: str | os.PathLike[str], channel: str) -> OwnerRecord:
    """登记本进程为唯一引擎；同根已有活跃引擎时抛出 OwnerConflict。"""
    root = Path(state_dir)
    inspection = inspect_owner(root)
    if inspection.status == "invalid":
        raise OwnerConflict("所有者登记损坏，拒绝覆盖；请人工检查 " + str(owner_path(root)))
    if inspection.status in ("active_engine", "unknown_live"):
        raise OwnerConflict(inspection.reason + "（state_dir=" + str(root) + "）")
    if inspection.status == "orphan_group":
        # 引擎侧只回收身份完全可核验的遗留组；宿主正常路径会先做同样的回收。
        earlier = inspection.record
        pgid = earlier.pgid if earlier else 0
        if pgid > 1:
            terminate_group(pgid, grace=3.0)
        elif _WINDOWS and earlier and earlier.child_pid > 1:
            terminate_group(0, grace=3.0, trusted_leader=earlier.child_pid)
    record = OwnerRecord(
        pid=os.getpid(),
        pgid=current_pgid(),
        host_pid=os.getppid(),
        boot_id=boot_id(),
        channel=str(channel),
        started_at=time.time(),
        cmdline=_proc_cmdline(os.getpid()),
        state_dir=str(root.resolve()),
    )
    _write_record(root, record)
    return record


def release_ownership(state_dir: str | os.PathLike[str] | None) -> None:
    """只删除属于本进程的登记；别人的登记绝不碰。"""
    if not state_dir:
        return
    record = read_owner(state_dir)
    if record is None or record.pid != os.getpid():
        return
    try:
        owner_path(state_dir).unlink()
    except OSError:
        pass


def record_child_group(state_dir: str | os.PathLike[str] | None, pid: int) -> None:
    """登记引擎所拉起子进程的 pid/pgid；只改属于自己的登记。"""
    if not state_dir or pid <= 0:
        return
    record = read_owner(state_dir)
    if record is None or record.pid != os.getpid():
        return
    stat = _proc_stat(pid)
    if stat is None:
        return
    record.child_pid = int(pid)
    record.child_pgid = int(stat[1])
    try:
        _write_record(Path(state_dir), record)
    except OSError:
        pass


def _windows_taskkill_exe() -> str:
    """taskkill 绝对路径（OD-ARCH-184）：引擎子进程 PATH 可能被裁剪，裸名会静默失败。"""
    root = os.environ.get("SystemRoot") or os.environ.get("windir") or ""
    if root:
        candidate = os.path.join(root, "System32", "taskkill.exe")
        if os.path.exists(candidate):
            return candidate
    return "taskkill"


def terminate_group(
    pgid: int, *, grace: float = 5.0, trusted_leader: Optional[int] = None
) -> bool:
    """按记录中的进程组回收整棵树。返回是否使用了 SIGKILL。

    只允许杀「组内全部是本产品进程」的组；否则抛 OwnerConflict，绝不误伤。
    """
    if _WINDOWS:
        target = int(trusted_leader) if trusted_leader and trusted_leader > 1 else int(pgid)
        if target <= 1:
            raise OwnerConflict("拒绝终止非法的进程号：%r" % (target,))
        if target == os.getpid():
            raise OwnerConflict("拒绝终止包含自身的进程组")
        if not is_alive(target):
            return False
        try:
            subprocess.run(
                [_windows_taskkill_exe(), "/PID", str(target), "/T", "/F"],
                capture_output=True,
                timeout=max(5.0, float(grace) + 5.0),
            )
        except (OSError, subprocess.SubprocessError):
            return False
        deadline = time.monotonic() + max(0.5, float(grace))
        while time.monotonic() < deadline:
            if not is_alive(target):
                return True
            time.sleep(0.05)
        return True
    if pgid <= 1:
        raise OwnerConflict("拒绝终止非法的进程组号：%r" % (pgid,))
    members = group_members(pgid)
    if not members:
        return False
    if trusted_leader is not None:
        if is_alive(trusted_leader):
            if not child_group_is_ours(trusted_leader, pgid):
                raise OwnerConflict("子进程组组长身份不一致，拒绝终止")
        elif not all(is_engine_cmdline(cmd) for _, cmd in members):
            # 组长已退出：只能凭「组内全是本产品进程」这一条来认定归属。
            raise OwnerConflict("子进程组包含非 OmniDesk 进程，拒绝终止")
    for pid, cmd in members:
        if pid == os.getpid():
            raise OwnerConflict("拒绝终止包含自身的进程组")
        if trusted_leader is None and not is_engine_cmdline(cmd):
            raise OwnerConflict("进程组包含非 OmniDesk 进程，拒绝终止")
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return False
    deadline = time.monotonic() + max(0.1, float(grace))
    while time.monotonic() < deadline:
        if not group_members(pgid):
            return False
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        return False
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline and group_members(pgid):
        time.sleep(0.05)
    return True


def reclaim_owner(
    state_dir: str | os.PathLike[str],
    *,
    grace: float = 5.0,
    our_host_pid: Optional[int] = None,
) -> dict:
    """宿主启动前回收遗留引擎；返回可写入证据的动作摘要。"""
    root = Path(state_dir)
    inspection = inspect_owner(root)
    result = {
        "state_dir": str(root),
        "status": inspection.status,
        "action": "none",
        "pgid": None,
        "child_pgid": None,
    }
    if inspection.status == "none":
        return result
    if inspection.status == "invalid":
        raise OwnerConflict("所有者登记损坏，拒绝覆盖：" + str(owner_path(root)))
    record = inspection.record
    assert record is not None
    result["pgid"] = record.pgid
    result["child_pgid"] = record.child_pgid or None

    if inspection.status == "active_engine":
        host_alive = bool(record.host_pid) and is_alive(record.host_pid)
        # pid 可能被无关进程复用：只有拿到「确认不是本产品进程」的命令行证据，
        # 才按登记失效处理；读不到命令行时保守按他人实例对待，绝不盲回收。
        host_cmd = _proc_cmdline(record.host_pid) if host_alive else []
        if host_alive and host_cmd and not _is_omnidesk_host_cmdline(host_cmd):
            host_alive = False
        if our_host_pid is None:
            # 引擎侧从不抢占仍登记为活跃的引擎。
            raise OwnerConflict("另一个 OmniDesk 实例正在使用同一数据根，未启动新引擎")
        # 宿主侧只有「别的宿主还在用」才拒绝；自己的上一次登记（宿主已崩溃）可回收。
        if host_alive and record.host_pid != our_host_pid:
            raise OwnerConflict("另一个 OmniDesk 实例正在使用同一数据根，未启动新引擎")
    if inspection.status in ("active_engine", "orphan_group"):
        if record.boot_id and record.boot_id != boot_id():
            owner_path(root).unlink(missing_ok=True)
            result["action"] = "removed_stale_record"
            return result
        forced = terminate_group(record.pgid, grace=grace) if record.pgid > 1 else False
        child_forced = False
        if record.child_pgid and record.child_pgid != record.pgid:
            child_forced = terminate_group(
                record.child_pgid, grace=grace, trusted_leader=record.child_pid or None
            )
        elif _WINDOWS and record.child_pid > 1:
            child_forced = terminate_group(
                0, grace=grace, trusted_leader=record.child_pid
            )
        forced = forced or child_forced
        result["action"] = "sigkill_group" if forced else "sigterm_group"
    elif inspection.status in ("pid_reused",):
        result["action"] = "removed_stale_record"
    else:  # unknown_live
        raise OwnerConflict(inspection.reason + "（state_dir=" + str(root) + "）")
    owner_path(root).unlink(missing_ok=True)
    return result
