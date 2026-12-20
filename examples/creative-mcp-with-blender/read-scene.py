"""Fixed reader for a trusted private snapshot; do not run project scripts."""
import json
from collections import Counter

import bpy

if bpy.app.online_access or bpy.context.preferences.filepaths.use_scripts_auto_execute:
    raise RuntimeError("Blender safety flags are required")
if len(bpy.data.libraries):
    raise RuntimeError("Only self-contained scenes are supported")

scene = bpy.context.scene
if scene is None or len(scene.objects) > 10_000:
    raise RuntimeError("Active scene is missing or exceeds the inventory bound")

counts = Counter(obj.type for obj in scene.objects)
print("SIGILRAIL_BLENDER_INVENTORY_V1 " + json.dumps(
    {"blenderVersion": list(bpy.app.version), "objectCount": len(scene.objects),
     "objectTypes": dict(counts)},
    separators=(",", ":"), sort_keys=True,
))
