"""Run only via the fixed Blender dispatch pilot template."""
import sys
from pathlib import Path

import bpy

mode, filename = sys.argv[sys.argv.index("--") + 1 :]
target = Path(filename)
if mode == "create":
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.mesh.primitive_cube_add(size=2.0)
    bpy.context.object.name = "Family AI 验收立方体"
    bpy.ops.wm.save_as_mainfile(filepath=str(target), check_existing=False)
elif mode == "verify":
    bpy.ops.wm.open_mainfile(filepath=str(target), load_ui=False, use_scripts=False)
    objects = tuple(bpy.data.objects)
    if len(objects) != 1 or objects[0].type != "MESH" or len(objects[0].data.vertices) != 8:
        raise ValueError("Unexpected geometry in Blender acceptance file")
    print("FAMILY_BLENDER_VERIFIED:" + ".".join(map(str, bpy.app.version)), flush=True)
else:
    raise ValueError("Unknown acceptance step")
