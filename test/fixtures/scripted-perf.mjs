// A perf command whose output is scripted per arm. usage: scripted-perf.mjs PKG STATE.json VALUES.json COUNTERDIR
// VALUES.json: {"champ": [..], "trial": [..]}; the arm is "champ" when PKG is the champion's package.
import * as fs from "node:fs";
import * as path from "node:path";

const [pkg, stateFile, valuesFile, counterDir] = process.argv.slice(2);
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf-8")) : {};
const arm = state.champion?.pkg === pkg ? "champ" : "trial";
const values = JSON.parse(fs.readFileSync(valuesFile, "utf-8"));
fs.mkdirSync(counterDir, { recursive: true });
const cf = path.join(counterDir, arm);
const n = fs.existsSync(cf) ? Number(fs.readFileSync(cf, "utf-8")) : 0;
fs.writeFileSync(cf, String(n + 1));
const list = values[arm];
console.log(JSON.stringify({ dec_tps: list[n % list.length] }));
