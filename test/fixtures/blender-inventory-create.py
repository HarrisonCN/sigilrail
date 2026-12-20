"""Create only a synthetic test scene in Blender's isolated working directory."""
import os
import bpy

bpy.ops.object.select_all(action="SELECT")
bpy.ops.object.delete()
for i in range(2):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(i * 3, 0, 0))
    bpy.context.object.name = "Not exposed mesh"
bpy.ops.object.camera_add()
bpy.context.object.name = "Not exposed camera"
bpy.ops.object.empty_add()
bpy.context.object.name = "Not exposed empty"
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath("fixture.blend"))
