# Formulation-First Discovery Step (Before Tiling)

*Credits:*
- **Mirage** (§3–§4, Wu et al., OSDI '25, `https://arxiv.org/abs/2405.05751`): equation-level fusion & commuting scalar norms past matmuls.
- **Cleave** (§2.2, `https://arxiv.org/abs/2610.07742`): decoupled algebraic search before operator scheduling.
- **Nautilus** (§4.3, `https://arxiv.org/abs/2604.14825`): structural decomposition of tiled GPU kernels.
- **Prism** (`https://arxiv.org/abs/2604.15272`): symbolic algebraic equivalence & superoptimization of tensor programs.
- **AlphaTensor** (Fawzi et al., Nature 2022, `https://doi.org/10.1038/s41586-022-05172-4`): algorithmic reduction of bilinear/tensor operations.

## Protocol (Run Before Editing Tiles or Registers on a Hotspot)

For a chosen hotspot (an expensive intermediate buffer write/read or host/dispatch launch gap):

1. **Write the exact computation as equations** (inputs, intermediates, reductions, outputs, shapes, dtypes).
2. **Enumerate `>= 3` distinct formulations** before touching tile sizes or VGPRs:
   - `existing`: current champion kernel/dispatch graph.
   - `streaming`: online / streaming accumulator eliminating an intermediate tensor or second pass.
   - `split-merge`: split-K / tile-partitioned reduction with explicit merge step.
   - `algebraic`: algebraic rewrite (e.g., commute norm/scale past matmul, cancel redundant transform, fuse residual/activation).
3. **Tabulate all 3 costs + exactness BEFORE coding:**

| Formulation | Kind | Equations / Rewrite | Intermediate Bytes | New Sync / Barriers | Numeric Contract |
|---|---|---|---|---|---|
| Baseline | `existing` | `Y = W * norm(X)` | e.g. `2 * T * H * 2 B` | none | `bitwise` |
| Streaming | `streaming` | `...` | e.g. `0 B` (in-register/LDS) | 1 WGP barrier | `bitwise` or `reordered-fp` |
| Split-Merge | `split-merge` | `...` | e.g. `S * T * N * 4 B` | final merge kernel | `reordered-fp` |
| Algebraic | `algebraic` | `Y = (W * X) / ||X||` | e.g. `0 B` | reduction sync | `reordered-fp` (requires 6-tier numeric gate!) |

4. **Pick one formulation and hand off to `loom_try`:**
   - State the chosen formulation, expected intermediate-byte / sync savings, and explicit `exact` vs `nonExact` (6-tier `lib/numericgate.ts`) requirement in `loom_try`'s `hypothesis`.
   - Never assume algebraic equivalence implies IEEE-754 bitwise parity (`d0 == d3`): mark `reordered-fp` explicitly!
