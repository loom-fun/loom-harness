// Loom guard rules, the loop breaker and the skill-dir prelude. Pure.
//
//   node --test test/guard.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopBreaker, checkCommand, needsGpuCheck, skillDirPrelude, sleepWait } from "../lib/guard.ts";

const quiet = { foreignGpu: [], markerPresent: false, maxBashTimeoutS: 900 };
const busy = { ...quiet, foreignGpu: [{ pid: 4242, ppid: 1, etimes: 5400, comm: "loom-serve", args: "loom-serve" }] };
const blocked = (c: string, st = quiet, t?: number) => checkCommand(c, st, t) !== undefined;

test("killing servers by name or filter is blocked while another run is on the GPU, however it is spelled", () => {
  assert.ok(blocked("pkill -9 -x loom-serve", busy));
  assert.ok(blocked("killall llama-server", busy));
  assert.ok(blocked("ps -eo pid,comm | awk '$2==\"loom-serve\"{print $1}' | xargs -r kill", busy));
  assert.ok(blocked("kill -9 $(pgrep -f loom-serve)", busy));
  assert.ok(blocked("python - <<'PY'\nimport subprocess\nsubprocess.run(['bash','-c','pkill loom-serve'])\nPY", busy), "a kill inside a script is still a kill");
  assert.match(checkCommand("pkill -9 -x loom-serve", busy)!.reason, /pid 4242.*not yours/);
  assert.ok(!blocked("pkill -f my-script", busy));
  assert.ok(!blocked("kill 1234", busy));
});

test("with nothing foreign on the GPU, cleaning up your own stale servers by name is allowed", () => {
  assert.ok(!blocked("pkill -9 -x loom-serve", quiet));
});

test("uploading to Hugging Face is blocked, a dry run is not; preparing and verifying are fine", () => {
  assert.ok(blocked("hf upload loom-fun/x ./pub"));
  assert.ok(blocked("huggingface-cli upload a b"));
  assert.ok(blocked("python publish_package.py upload pub/"));
  assert.ok(blocked('python "$CARD/publish_package.py" upload "$W/pub" --repo loom-fun/x'));
  assert.ok(!blocked('python "$CARD/publish_package.py" upload "$W/pub" --repo loom-fun/x --dry-run'));
  assert.ok(!blocked("python publish_package.py prepare pkg pub"));
  assert.ok(!blocked("loom-fetch pub/model.json --materialize=copy"));
  assert.ok(!blocked("hf download unsloth/x file.gguf"));
});

test("compiling llama.cpp is blocked", () => {
  assert.ok(blocked("git clone https://github.com/ggml-org/llama.cpp"));
  assert.ok(blocked("cmake -B build -S ~/llama.cpp"));
  assert.ok(!blocked("ls llama.cpp-releases"));
});

test("a long script through a pipe is blocked, redirected to a file is not, reading its source is not", () => {
  assert.ok(blocked("qualify.sh pkg url gguf bench | tail -60"));
  assert.ok(blocked("bash $S/finalize.sh a b c d | grep PASS"));
  assert.ok(!blocked('LEVEL=full bash "$BENCH/gates.sh" "$W/pkg" "$W/bench" 2>&1 | tee "$W/bench/g.log"'), "tee writes the log; allowed");
  assert.ok(blocked('LEVEL=full bash "$BENCH/gates.sh" "$W/pkg" "$W/bench" 2>&1 | tail -30'));
  assert.ok(!blocked("cat /p/skills/loom-benchmark/scripts/finalize.sh | head -80"));
  assert.ok(!blocked("grep -n CACHE /p/skills/loom-benchmark/scripts/gates.sh | head -15"));
  assert.ok(!blocked("curl -sf http://127.0.0.1:8160/v1/status | grep -q ready"));
  assert.ok(!blocked("qualify.sh pkg url gguf bench > qualify.log 2>&1; tail -60 qualify.log"));
  assert.ok(!blocked("cat qualify.log | tail -5"));
});

test("a very long foreground timeout is blocked", () => {
  assert.ok(blocked("sleep 5", quiet, 1200));
  assert.ok(!blocked("sleep 5", quiet, 600));
  assert.ok(!blocked("sleep 5", quiet, undefined));
});

test("starting GPU work while another run is on the GPU is blocked, naming it", () => {
  const d = checkCommand("~/loom/.venv/bin/loom-serve --model=x", busy);
  assert.match(d!.reason, /loom-serve \(pid 4242, running 90 min\).*not yours/);
  assert.ok(blocked("bash serve.sh ink 8160 amdgpu none m.json", busy));
  assert.ok(blocked("python perf.py http://x", busy));
  assert.ok(blocked("nohup llama-server -m a.gguf &", busy));
});

test("merely mentioning a GPU program, or reading its docs, is not starting one", () => {
  assert.ok(!blocked("grep -n loom-serve README.md", busy));
  assert.ok(!blocked("echo loom-serve is great", busy));
  assert.ok(!blocked("loom-serve --help | head", { ...busy, foreignGpu: [] }));
  assert.equal(needsGpuCheck("grep loom-serve x"), false);
  assert.equal(needsGpuCheck("loom-serve --model=x"), true);
});

test("a qualify marker blocks GPU launches", () => {
  assert.match(checkCommand("loom-serve --model=x", { ...quiet, markerPresent: true })!.reason, /qualify or finalize/);
});

test("a quiet machine allows GPU launches", () => {
  assert.ok(!blocked("loom-serve --model=x", quiet));
});

test("the skill-dir export is prepended only when the command uses the variable without setting it", () => {
  const dir = "/p/.agents/skills";
  assert.equal(skillDirPrelude("echo hi", dir), undefined);
  assert.equal(skillDirPrelude('export LOOM_SKILL_DIR=/x; "$LOOM_SKILL_DIR/scripts/a.sh"', dir), undefined);
  assert.match(skillDirPrelude('"$LOOM_SKILL_DIR/scripts/a.sh"', dir)!, /^export LOOM_SKILL_DIR=\/p\/\.agents\/skills\/loom-optimize;/);
  assert.match(skillDirPrelude('python /p/.agents/skills/loom-benchmark/scripts/x.py "${LOOM_SKILL_DIR}/y"', dir)!, /loom-benchmark;/);
});

test("the loop breaker blocks the Nth identical call in a row and resets on a different one", () => {
  const lb = new LoopBreaker(4);
  const call = { command: "sed -n 280,360p  gen.py" };
  assert.equal(lb.record("bash", call), undefined);
  assert.equal(lb.record("bash", { command: "sed -n 280,360p gen.py" }), undefined, "whitespace-equivalent counts as the same");
  assert.equal(lb.record("bash", call), undefined);
  assert.match(lb.record("bash", call)!.reason, /4 times in a row/);
  assert.equal(lb.record("read", { path: "a" }), undefined);
  assert.equal(lb.record("bash", call), undefined, "count restarted");
});

test("launch detection looks at the command actually run, not text inside strings or heredocs", () => {
  assert.ok(blocked("VAR=1 ~/loom/.venv/bin/loom-serve --model=x", busy));
  assert.ok(blocked("time python3 /p/skills/loom-benchmark/scripts/perf.py http://x label", busy));
  assert.ok(blocked('bash -c "loom-serve --model=x"', busy));
  assert.ok(blocked("echo start && nohup bash $S/serve.sh a 8160 amdgpu none m.json &", busy));
  assert.ok(!blocked("cat <<'EOF' > run.sh\nloom-serve --model=x\nEOF", busy), "text being written to a file is not a launch");
  assert.ok(!blocked('echo "loom-serve is running"', busy));
  assert.ok(!blocked("python3 - <<'PY'\nprint('loom-serve')\nPY", busy));
  assert.ok(!blocked("cat gates.sh | head -20", busy));
  assert.ok(!blocked("~/loom/.venv/bin/loom-serve --help 2>&1 | head -120", busy), "--help does not use the GPU");
});

test("waiting in the turn by sleeping is refused: a long sleep, a counted poll loop, a slow while/until poll", () => {
  const st = { ...quiet, maxSleepS: 60 };
  assert.match(checkCommand("sleep 300; tail -5 run.log", st)!.reason, /job_start.*job_status.*end your turn/s);
  assert.ok(blocked("sleep 2m && cat out.txt", st));
  assert.ok(blocked("for i in $(seq 1 36); do [ -f done.json ] && break; sleep 10; done", st), "36 x 10 s");
  assert.ok(blocked("for i in {1..20}; do tmux capture-pane -p -t %62 | tail -3; sleep 15; done", st));
  assert.ok(blocked("until grep -q DONE log; do sleep 30; done", st));
  assert.ok(blocked(`bash -c "sleep 600; ls"`, st), "a bash -c payload runs");
  assert.equal(sleepWait("for i in $(seq 1 36); do sleep 10; done", 60), 360);
});

test("short pauses and sleeps that are only text are not waits", () => {
  const st = { ...quiet, maxSleepS: 60 };
  assert.ok(!blocked("loom-serve --model=x & sleep 5; curl localhost:8000/health", st), "a server start");
  assert.ok(!blocked("until curl -sf localhost:8000/health; do sleep 2; done", st), "polls a server start every 2 s");
  assert.ok(!blocked("for i in 1 2 3; do sleep 1; done", st));
  assert.ok(!blocked("cat <<'EOF' > wait.sh\nsleep 600\nEOF", st), "a script being written");
  assert.ok(!blocked(`echo "the hold was a sleep 1800"`, st));
  assert.ok(!blocked("grep -n 'sleep 300' scripts/*.sh", st));
  assert.ok(!blocked("sleep 300", { ...st, maxSleepS: 0 }), "maxSleepS 0 turns it off");
  assert.ok(!blocked("sleep 300", quiet), "no maxSleepS in the state: off");
});
