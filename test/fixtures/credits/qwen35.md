# Credits

| Technique | Source / Ref | Author(s) | Link | License | Trial / Commit |
|---|---|---|---|---|---|
| Exact top-k | Qrita (arXiv:2602.01518) | Park et al. | https://arxiv.org/abs/2602.01518 | paper | t4 |
| Unique-expert dedup | sister port t9 (tried); related: arXiv:2610.34440, Nihmar/omphalos#551 | Loom team; Yuzheng Lan; Nihmar | local `../inkling2` ; https://arxiv.org/abs/2610.34440 ; https://github.com/Nihmar/omphalos/pull/551 | internal; paper; unknown | t27 / bc42f2f |
| DFlash block-diffusion drafter (method) | DFlash: Block Diffusion for Flash Speculative Decoding, arXiv:2602.06036 | Jian Chen, Yesheng Liang, Zhijian Liu (z-lab) | https://arxiv.org/abs/2602.06036 ; https://github.com/z-lab/dflash | paper | drafter in every drafted row (all champions) |
| DFlash drafter checkpoint: z-lab/Qwen3.5-35B-A3B-DFlash (joint retrain by Z-Lab and Modal), GGUF by Anbeeld | Hugging Face | z-lab / Modal; Anbeeld | https://huggingface.co/Anbeeld/Qwen3.5-35B-A3B-DFlash-GGUF | Apache-2.0 | drafter in every drafted row (all champions) |
| Chunked WY prefill (parked, not shipped) | sister port | Loom team | https://github.com/loom-fun/loom-skills/pull/1317 | MIT | t68 |
| A later champion's kernel | somewhere | someone | https://github.com/a/b/pull/1 | MIT | t9 |
| Own idea | local | Loom team | local `../inkling2` | internal | t4 |

<!-- harness:credits:start (kept up to date by the harness) -->

## Recorded by the harness

- t5: Transposes the value cache within each 16-token KV page — Nathanw1014, [strix-llama.cpp#159](https://github.com/Nathanw1014/strix-llama.cpp), MIT; dpeabody-amd, [rocKE#13895](https://github.com/ROCm/rocKE), MIT

<!-- harness:credits:end -->
