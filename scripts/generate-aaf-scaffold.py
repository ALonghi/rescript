"""
Regenerate the AAF scaffold the browser-side AAF export patches
(lib/aaf/patchAaf.ts): a TopLevel CompositionMob whose tracks hold one
template of each component the export writes, which it clones once for every
one it needs, and the media's SourceMob and MasterMob.

- Picture (slot 1): a SourceClip, a Filler, and an Avid Motion Control effect
  (a speed change: an OperationGroup over a SourceClip) as Media Composer
  writes it (OperationDef_VideoSpeedControl's ID, named "Motion Control";
  SpeedRatio, AAF Edit Protocol 12.3; the speed and offset maps Avid and
  OpenTimelineIO read the speed from).
- Sound (slot 2): a SourceClip and a Filler.
- Markers (event slot 1000): a DescriptiveMarker as Media Composer writes one
  (AAF Edit Protocol 10.1: Event::Comment, and a Comment in UserComments;
  Avid's own comment and colour attributes).

Needs pyaaf2: python3 -m venv ~/.cache/rescript-aaf-venv &&
~/.cache/rescript-aaf-venv/bin/pip install pyaaf2, then
Run: ~/.cache/rescript-aaf-venv/bin/python scripts/generate-aaf-scaffold.py
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import aaf2
from aaf2.auid import AUID
from aaf2.rational import AAFRational

ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "assets" / "aaf"

EDIT_RATE = 30
MEDIA_FRAMES = 10_000_000
MARKER_URL = "file:///RESCRIPT_MEDIA_PLACEHOLDER"
MARKER_NAME = "RESCRIPT_MEDIA_PLACEHOLDER"  # 26 chars — keep in sync with lib/aaf/patchAaf.ts
COMMENT = "RESCRIPT_MARKER"  # a marker's name, rewritten per marker
MARKER_SLOT_ID = 1000

# Media Composer's Motion Control (as in its exports: OpenTimelineIO's
# tests/sample_data/linear_speed_effects.aaf): the Edit Protocol's Video
# Speed Control operation, under Avid's name, with Avid's parameters.
MOTION_CONTROL = AUID("9d2ea890-0968-11d3-8a38-0050040ef7d2")
AVID_INT_PARAMS = [
    ("AvidMotionPulldown", "f7ffed29-fc8e-43ed-943a-4b57b5c157ee", 0),
    ("AvidMotionOutputFormat", "8dde1839-6862-4874-a1e9-4fbd1164f22a", 2),
    ("AvidPhase", "5b22ff71-c51b-11d3-a069-006094eb75cb", 0),
    ("AvidMotionInputFormat", "1c5a02d5-e503-4ca6-8617-d7914bb8ac03", 2),
]
SPEED_RATIO = "72559a80-24d7-11d3-8a50-0050040ef7d2"
SPEED_MAP = "8d56827c-847e-11d5-935a-50f857c10000"  # PARAM_SPEED_MAP_U: the speed, one point
SPEED_OFFSET_MAP = "8d56827d-847e-11d5-935a-50f857c10000"  # PARAM_SPEED_OFFSET_MAP_U: source offset by output frame
LINEAR_INTERP = "5b6c85a4-0ede-11d3-80a9-006008143e6f"
AVID_CUBIC_INTERP = "a04a5439-8a0e-4cb7-975f-a5b255866883"
# Media Composer's red marker.
MARKER_RGB = {"red": 41471, "green": 12134, "blue": 6564}


def param_def(f, name: str, auid: str, typedef: str):
    pdef = f.create.ParameterDef(AUID(auid), name, "", typedef)
    f.dictionary.register_def(pdef)
    return pdef


def interpolation_def(f, name: str, auid: str, description: str):
    idef = f.create.InterpolationDef(AUID(auid), name, description)
    f.dictionary.register_def(idef)
    return idef


def control_point(f, time: AAFRational, value: AAFRational):
    point = f.create.ControlPoint()
    point["Time"].value = time
    point.value = value
    point["EditHint"].value = "RelativeFixed"
    return point


def motion_control(f, master, master_slot):
    """A speed change: Avid's Motion Control over one SourceClip (the values are rewritten per clip)."""
    int_defs = [(param_def(f, name, auid, "aafInt32"), value) for name, auid, value in AVID_INT_PARAMS]
    ratio_def = param_def(f, "SpeedRatio", SPEED_RATIO, "Rational")
    speed_def = param_def(f, "PARAM_SPEED_MAP_U", SPEED_MAP, "Rational")
    offset_def = param_def(f, "PARAM_SPEED_OFFSET_MAP_U", SPEED_OFFSET_MAP, "Rational")
    linear = interpolation_def(f, "LinearInterp", LINEAR_INTERP, "Linear keyframe interpolation")
    cubic = interpolation_def(f, "AvidCubicInterpolator", AVID_CUBIC_INTERP, "Avid cubic interpolation")

    op_def = f.create.OperationDef(MOTION_CONTROL, "Motion Control", "")
    f.dictionary.register_def(op_def)
    op_def.media_kind = "Picture"
    op_def["IsTimeWarp"].value = True
    op_def["Bypass"].value = 0
    op_def["NumberInputs"].value = 1
    op_def["OperationCategory"].value = "OperationCategory_Effect"
    op_def["ParametersDefined"].extend([d for d, _ in int_defs[:3]] + [ratio_def, int_defs[3][0]])

    group = f.create.OperationGroup(op_def, 2)
    group.media_kind = "Picture"
    group.segments.append(master.create_source_clip(slot_id=master_slot.slot_id, start=0, length=1, media_kind="Picture"))
    # In Media Composer's order: three Avid constants, the two maps, the ratio, the last constant.
    for pdef, value in int_defs[:3]:
        group.parameters.append(f.create.ConstantValue(pdef, value))
    speed = f.create.VaryingValue()
    speed.parameterdef = speed_def
    speed["Interpolation"].value = cubic
    speed["PointList"].append(control_point(f, AAFRational(0, 1), AAFRational(1, 2)))
    group.parameters.append(speed)
    offset = f.create.VaryingValue()
    offset.parameterdef = offset_def
    offset["Interpolation"].value = linear
    offset["PointList"].extend([control_point(f, AAFRational(0, 1), AAFRational(0, 1)), control_point(f, AAFRational(2, 1), AAFRational(1, 1))])
    group.parameters.append(offset)
    group.parameters.append(f.create.ConstantValue(ratio_def, AAFRational(2, 1)))
    group.parameters.append(f.create.ConstantValue(int_defs[3][0], int_defs[3][1]))
    return group


def marker(f, described_slot: int):
    """A marker at frame 0 named COMMENT on the track `described_slot`, as Media Composer writes one."""
    m = f.create.DescriptiveMarker()
    m.media_kind = "DescriptiveMetadata"
    m["Position"].value = 0
    m["Comment"].value = COMMENT
    m["DescribedSlots"].value = {described_slot}
    m["UserComments"].append(f.create.TaggedValue("Comment", COMMENT))
    m["CommentMarkerAttributeList"].extend([f.create.TaggedValue("_ATN_CRM_COLOR", "Red"), f.create.TaggedValue("_ATN_CRM_COM", COMMENT)])
    m["CommentMarkerColor"].value = MARKER_RGB
    return m


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out = OUT_DIR / "scaffold.aaf"

    with aaf2.open(str(out), "w") as f:
        src = f.create.SourceMob()
        src.name = MARKER_NAME
        desc = f.create.ImportDescriptor()
        loc = f.create.NetworkLocator()
        loc["URLString"].value = MARKER_URL
        desc["Locator"].value = [loc]
        src.descriptor = desc
        f.content.mobs.append(src)

        pic = src.create_picture_slot(EDIT_RATE)
        pic.segment.length = MEDIA_FRAMES
        snd = src.create_sound_slot(EDIT_RATE)
        snd.segment.length = MEDIA_FRAMES

        master = f.create.MasterMob()
        master.name = MARKER_NAME
        f.content.mobs.append(master)
        mps = master.create_timeline_slot(EDIT_RATE)
        mps.segment = src.create_source_clip(slot_id=pic.slot_id, start=0, length=MEDIA_FRAMES, media_kind="Picture")
        mss = master.create_timeline_slot(EDIT_RATE)
        mss.segment = src.create_source_clip(slot_id=snd.slot_id, start=0, length=MEDIA_FRAMES, media_kind="Sound")

        comp = f.create.CompositionMob("Rescript Edit")
        comp["UsageCode"].value = AUID("0d010102-0101-0700-060e-2b3404010101")
        f.content.mobs.append(comp)

        slots = {}
        for kind, master_slot in [("Picture", mps), ("Sound", mss)]:
            seq = f.create.Sequence(media_kind=kind)
            seq.components.append(master.create_source_clip(slot_id=master_slot.slot_id, start=0, length=1, media_kind=kind))
            seq.components.append(f.create.Filler(kind, 1))
            if kind == "Picture":
                seq.components.append(motion_control(f, master, master_slot))
            slot = comp.create_timeline_slot(EDIT_RATE)
            slot.segment = seq
            slot["PhysicalTrackNumber"].value = 1
            slots[kind] = slot

        events = f.create.EventMobSlot()
        events["SlotID"].value = MARKER_SLOT_ID
        events["EditRate"].value = EDIT_RATE
        events["PhysicalTrackNumber"].value = 1
        markers = f.create.Sequence(media_kind="DescriptiveMetadata")
        markers.components.append(marker(f, slots["Picture"].slot_id))
        events.segment = markers
        comp.slots.append(events)

        meta = {
            "editRate": EDIT_RATE,
            "markerUrl": MARKER_URL,
            "markerName": MARKER_NAME,
            "comment": COMMENT,
            "sourceMobId": str(src.mob_id),
            "masterMobId": str(master.mob_id),
            "compMobId": str(comp.mob_id),
            "masterPictureSlot": mps.slot_id,
            "masterSoundSlot": mss.slot_id,
            "pictureSlot": slots["Picture"].slot_id,
            "soundSlot": slots["Sound"].slot_id,
            "markerSlot": MARKER_SLOT_ID,
        }

    with aaf2.open(str(out), "r") as f:
        tops = [m.name for m in f.content.toplevel()]
        if tops != ["Rescript Edit"]:
            raise SystemExit(f"expected TopLevel composition, got {tops!r}")

    meta_path = OUT_DIR / "scaffold.meta.json"
    meta_path.write_text(json.dumps(meta, indent=2) + "\n")
    print(f"wrote {out} ({os.path.getsize(out)} bytes)")
    print(f"wrote {meta_path}")


if __name__ == "__main__":
    main()
