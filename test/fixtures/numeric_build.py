#!/usr/bin/env python3
"""A stand-in build for the numeric gate's tests: GDN_FUSED2=1 launches g_gdn_fa (the numeric path); P01_HOOKS marks the
package; the model id names the build ("numeric" or "exact")."""
import json, os, sys
pkg = sys.argv[1]
on = os.environ.get("GDN_FUSED2", "0") not in ("", "0")
os.makedirs(os.path.join(pkg, "program"), exist_ok=True)
open(os.path.join(pkg, "program", "llm.loom"), "w").write(f"kernel.launch @{'g_gdn_fa_rdna4' if on else 'g_gdn_recurrence_pf'}\n// hooks {os.environ.get('P01_HOOKS', '0')}\n")
json.dump({"variants": {"v": {"services": {"s": {"config": {}}}}}}, open(os.path.join(pkg, "model.json"), "w"))
json.dump({"model_id": "numeric" if on else "exact"}, open(os.path.join(pkg, "llm_config.json"), "w"))
