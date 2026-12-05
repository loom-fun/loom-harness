// A perf command with the warm A/B protocol of scripts/loom/perf_decode.py, without a GPU.
// usage: warm-perf.mjs PKG LOG [--serve]
//   --serve: start a "server" for PKG, print {"url"} and keep it until stdin closes (logs "serve PKG" and "stop PKG")
//   else: measure the server at LOOM_PERF_URL (logs "warm PKG SERVED-PKG"), or PKG cold (logs "cold PKG");
//   prints PKG/m.json.
import * as fs from "node:fs";
import * as http from "node:http";

const [pkg, log, flag] = process.argv.slice(2);
const note = (s) => fs.appendFileSync(log, `${s}\n`);
if (flag === "--serve") {
  const srv = http.createServer((_, res) => res.end(JSON.stringify({ pkg })));
  srv.listen(0, "127.0.0.1", () => {
    note(`serve ${pkg}`);
    console.log(JSON.stringify({ url: `http://127.0.0.1:${srv.address().port}`, ready_s: 0 }));
  });
  process.stdin.resume();
  process.stdin.on("end", () => {
    note(`stop ${pkg}`);
    srv.close(() => process.exit(0));
  });
} else {
  const url = process.env.LOOM_PERF_URL;
  if (url) {
    const served = JSON.parse(await (await fetch(url)).text()).pkg;
    note(`warm ${pkg} ${served}`);
  } else note(`cold ${pkg}`);
  process.stdout.write(fs.readFileSync(`${pkg}/m.json`, "utf-8"));
}
