// 红果官方高清（1080P HEVC）取址桥 —— 调用 phone_account SDK v5 解析器。
//
// 背景：2026-11-23 起，上游播放接口对「纯 HTTP 签名」一律返回 HTTP 200 + 0 字节，
// 只有用官方 SDK（libmetasec_ml.so）算出 X-Medusa digest、再向 mssdk 换 SDI token，
// 才能拿到 1080P/720P 的 video_model 与 CENC 内容密钥。
//
// 优先以常驻 --serve 守护子进程方式复用 Unicorn 模拟器与会话（后续每集约 0.5–1s），
// 进程异常退出或超时时自动重建，彻底消除每集冷启动 Python/Unicorn 的 4–5 秒开销。
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "sdk-playback", "resolve_cli.py");

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function createSdkPlayback(options = {}) {
  const python = String(options.python || process.env.HONGGUO_PYTHON || "python3").trim() || "python3";
  const cacheRoot = path.resolve(
    String(options.cacheDir || process.env.SDK_CACHE_DIR || path.join(process.env.DATA_DIR || "/app/data", "sdk-cache"))
  );
  const timeoutMs = positiveInt(options.timeoutMs || process.env.HONGGUO_SDK_TIMEOUT_MS, 45000);
  const disabledMs = positiveInt(options.disabledMs, 5 * 60 * 1000);

  let disabledUntil = 0;
  let lastError = "";
  let closed = false;

  // 常驻子进程状态：串行排队，避免重复起多份 Unicorn 模拟器占内存。
  let worker = null;
  let stdoutBuf = "";
  let stderrBuf = "";
  let reqIdSeq = 0;
  let activeJob = null;
  const queue = [];

  const stats = { ok: 0, failed: 0, lastError: "", lastErrorAt: 0, disabledUntil: 0, restarts: 0 };

  function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function killWorker() {
    const proc = worker;
    worker = null;
    stdoutBuf = "";
    stderrBuf = "";
    if (!proc) return;
    try { proc.stdin.end(); } catch {}
    try { proc.kill("SIGTERM"); } catch {}
    setTimeout(() => {
      try { if (proc.exitCode === null) proc.kill("SIGKILL"); } catch {}
    }, 1500).unref();
  }

  function finishActive(err, value) {
    const job = activeJob;
    if (!job) return;
    activeJob = null;
    clearTimeout(job.timer);
    if (err) job.reject(err);
    else job.resolve(value);
    pump();
  }

  function ensureWorker() {
    if (worker && worker.exitCode === null && !worker.killed) return worker;
    if (!fs.existsSync(SCRIPT)) throw fail("SDK_UNAVAILABLE", "SDK 解析器缺失");
    try {
      fs.mkdirSync(cacheRoot, { recursive: true });
    } catch (error) {
      throw fail("SDK_UNAVAILABLE", "SDK 缓存目录不可写: " + error.message);
    }
    const child = spawn(python, [SCRIPT, "--serve", "--cache", cacheRoot], {
      cwd: HERE,
      env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    worker = child;
    stdoutBuf = "";
    stderrBuf = "";
    stats.restarts += 1;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk) => {
      if (worker !== child) return;
      stdoutBuf += chunk;
      if (stdoutBuf.length > 4 * 1024 * 1024) {
        killWorker();
        finishActive(fail("SDK_FAILED", "SDK 输出过大"));
        return;
      }
      let nl = stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf("\n");
        if (!line || !activeJob) continue;
        let parsed = null;
        try { parsed = JSON.parse(line); } catch {}
        if (!parsed || typeof parsed !== "object") continue;
        if (parsed.id !== undefined && parsed.id !== activeJob.id) continue;
        if (parsed.ok === true && parsed.warmed === true) {
          finishActive(null, true);
        } else if (parsed.ok === true && parsed.model && Array.isArray(parsed.model.video_list)) {
          finishActive(null, parsed.model);
        } else {
          const detail = String(parsed.error || "SDK 返回异常").slice(0, 300);
          finishActive(fail("SDK_FAILED", "SDK 取址失败: " + detail));
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      if (worker !== child) return;
      if (stderrBuf.length < 8192) stderrBuf += chunk;
    });

    child.on("error", (error) => {
      if (worker === child) worker = null;
      const message = String((error && error.message) || error);
      const err = /ENOENT|spawn .* ENOENT/.test(message)
        ? fail("SDK_UNAVAILABLE", "找不到 Python 解释器: " + python)
        : fail("SDK_FAILED", "SDK 进程启动失败: " + message);
      finishActive(err);
    });

    child.on("close", (code) => {
      if (worker !== child) return;
      worker = null;
      const detail = stderrBuf.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || ("退出码 " + code);
      const err = /ModuleNotFoundError|No module named|ImportError/.test(detail + " " + stderrBuf)
        ? fail("SDK_UNAVAILABLE", "Python 依赖缺失: " + detail)
        : fail("SDK_FAILED", "SDK 守护进程退出: " + String(detail).slice(0, 300));
      finishActive(err);
    });

    return child;
  }

  function pump() {
    if (closed || activeJob || !queue.length) return;
    const job = queue.shift();
    let proc;
    try {
      proc = ensureWorker();
    } catch (error) {
      job.reject(error);
      pump();
      return;
    }
    activeJob = job;
    job.timer = setTimeout(() => {
      if (activeJob !== job) return;
      killWorker();
      finishActive(fail("SDK_TIMEOUT", "SDK 取址超时（" + timeoutMs + "ms）"));
    }, timeoutMs);
    try {
      const payload = job.cmd ? { id: job.id, cmd: job.cmd } : { id: job.id, video: job.epId };
      proc.stdin.write(JSON.stringify(payload) + "\n");
    } catch (error) {
      killWorker();
      finishActive(fail("SDK_FAILED", "SDK 写入失败: " + String((error && error.message) || error)));
    }
  }

  function enqueue(epId) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(fail("SDK_FAILED", "SDK 服务已关闭"));
      queue.push({ id: ++reqIdSeq, epId: String(epId), resolve, reject, timer: null });
      pump();
    });
  }

  function warmup() {
    if (closed || Date.now() < disabledUntil) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      queue.push({ id: ++reqIdSeq, cmd: "warmup", resolve, reject, timer: null });
      pump();
    }).catch(() => false);
  }

  return {
    enabled: true,
    cacheDir: cacheRoot,
    stats,
    get available() {
      return !closed && Date.now() >= disabledUntil;
    },
    warmup,
    close() {
      closed = true;
      killWorker();
      finishActive(fail("SDK_FAILED", "SDK 服务已关闭"));
      while (queue.length) queue.shift().reject(fail("SDK_FAILED", "SDK 服务已关闭"));
    },
    async resolve(epId) {
      if (Date.now() < disabledUntil) {
        throw fail("SDK_DISABLED", "SDK 通道暂时禁用（" + lastError + "）");
      }
      if (!/^[0-9]{5,30}$/.test(String(epId))) throw fail("SDK_FAILED", "非法的分集 id");
      const started = Date.now();
      try {
        const model = await enqueue(epId);
        stats.ok += 1;
        stats.lastError = "";
        if (process.env.HONGGUO_SDK_DEBUG === "1") {
          console.log(JSON.stringify({ event: "sdk_playback_ok", epId: String(epId), ms: Date.now() - started }));
        }
        return model;
      } catch (error) {
        stats.failed += 1;
        lastError = String((error && error.message) || error).slice(0, 300);
        stats.lastError = lastError;
        stats.lastErrorAt = Date.now();
        if (error && error.code === "SDK_UNAVAILABLE") {
          disabledUntil = Date.now() + disabledMs;
          stats.disabledUntil = disabledUntil;
          console.error(JSON.stringify({ event: "sdk_playback_unavailable", message: lastError }));
        }
        throw error;
      }
    },
  };
}
