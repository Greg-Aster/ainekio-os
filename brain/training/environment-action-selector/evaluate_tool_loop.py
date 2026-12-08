#!/usr/bin/env python3
"""Evaluate Qwen3.5 Tool-Loop LoRAs (0.8B and 9B) via teacher-forced multi-turn scoring AND closed-loop simulation."""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import time
from pathlib import Path
from typing import Any

os.environ.setdefault("UNSLOTH_COMPILE_DISABLE", "1")
os.environ.setdefault("TORCH_COMPILE_DISABLE", "1")

from train_tool_loop import normalize_messages, verify_split_and_manifest

EMBODIED_NATIVE_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "sense_environment",
            "description": "Inspect live camera frame, capture high-res photo, project 2D [x,y] [0..1000] image points to MoGe-2 metric range/bearing, check depth clearance, read 8-sector curiosity, or mark track inspected.",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "required": [],
                "properties": {
                    "inspect_frame": {"type": "boolean"},
                    "capture_photo": {"type": "boolean"},
                    "points": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "additionalProperties": False,
                            "required": ["label", "point"],
                            "properties": {
                                "label": {"type": "string"},
                                "point": {"type": "array", "items": {"type": "number"}, "minItems": 2, "maxItems": 2},
                            },
                        },
                    },
                    "depth": {"type": "boolean"},
                    "curiosity_sectors": {"type": "boolean"},
                    "mark_inspected_track_id": {"type": "string"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "move_body",
            "description": "Move body via IMU relative_turn (+left/-right deg), metric walk, approach a 2D [x,y] [0..1000] image point or visible track, or stop/release.",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "required": ["mode"],
                "properties": {
                    "mode": {"type": "string", "enum": ["walk", "relative_turn", "approach", "stop"]},
                    "direction": {"type": "string", "enum": ["forward", "backward", "left", "right"]},
                    "degrees": {"type": "number"},
                    "meters": {"type": "number"},
                    "target_point": {"type": "array", "items": {"type": "number"}, "minItems": 2, "maxItems": 2},
                    "target_label_or_id": {"type": "string"},
                    "stop_meters": {"type": "number"},
                    "speed": {"type": "number"},
                    "release_servos": {"type": "boolean"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "control_posture_or_expression",
            "description": "Execute posture/Freestyle gesture via Body Control or set LCD face expression.",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "required": ["kind"],
                "properties": {
                    "kind": {"type": "string", "enum": ["posture", "freestyle_gesture", "face_expression", "head_pan_tilt"]},
                    "description": {"type": "string"},
                    "expression": {"type": "string"},
                    "pan_deg": {"type": "number"},
                    "tilt_deg": {"type": "number"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "speak_aloud",
            "description": "Emit mid-loop spoken update (conversation) or inner thought (inner) without exiting loop.",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "required": ["text"],
                "properties": {
                    "text": {"type": "string"},
                    "mode": {"type": "string", "enum": ["conversation", "inner"]},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "delegate_operator",
            "description": "Delegate computer/web task to big_brother_tool, run memory_search, or dispatch background_agent.",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "required": ["target", "request"],
                "properties": {
                    "target": {"type": "string", "enum": ["big_brother_tool", "memory_search", "background_agent"]},
                    "request": {"type": "string"},
                    "agent_id": {"type": "string"},
                    "read_only": {"type": "boolean"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "complete_or_park_objective",
            "description": "Terminate loop, commit objective status/evidence, and optionally speak final reply.",
            "parameters": {
                "type": "object",
                "additionalProperties": False,
                "required": ["status", "summary"],
                "properties": {
                    "status": {"type": "string", "enum": ["completed", "parked", "failed", "await_user"]},
                    "summary": {"type": "string"},
                    "evidence_frame_id": {"type": "string"},
                    "next_hint": {"type": "string"},
                    "speak_final": {"type": "string"},
                },
            },
        },
    },
]


def build_sim_tools(has_look: bool) -> list[dict[str, Any]]:
    cloned = copy.deepcopy(EMBODIED_NATIVE_TOOLS)
    if not has_look:
        for tool in cloned:
            if tool["function"]["name"] == "control_posture_or_expression":
                kind_prop = tool["function"]["parameters"]["properties"]["kind"]
                kind_prop["enum"] = [k for k in kind_prop["enum"] if k != "head_pan_tilt"]
    return cloned


TOOL_SCHEMAS: dict[str, dict[str, Any]] = {
    "sense_environment": {
        "required": [],
        "types": {
            "inspect_frame": "boolean",
            "capture_photo": "boolean",
            "points": "array",
            "depth": "boolean",
            "curiosity_sectors": "boolean",
            "mark_inspected_track_id": "string",
        },
    },
    "move_body": {
        "required": ["mode"],
        "enums": {
            "mode": {"walk", "relative_turn", "approach", "stop"},
            "direction": {"forward", "backward", "left", "right"},
        },
        "types": {
            "mode": "string",
            "direction": "string",
            "degrees": "number",
            "meters": "number",
            "target_point": "array",
            "target_label_or_id": "string",
            "stop_meters": "number",
            "speed": "number",
            "release_servos": "boolean",
        },
    },
    "control_posture_or_expression": {
        "required": ["kind"],
        "enums": {
            "kind": {"posture", "freestyle_gesture", "face_expression", "head_pan_tilt"},
        },
        "types": {
            "kind": "string",
            "description": "string",
            "expression": "string",
            "pan_deg": "number",
            "tilt_deg": "number",
        },
    },
    "speak_aloud": {
        "required": ["text"],
        "enums": {"mode": {"conversation", "inner"}},
        "types": {"text": "string", "mode": "string"},
    },
    "delegate_operator": {
        "required": ["target", "request"],
        "enums": {"target": {"big_brother_tool", "memory_search", "background_agent"}},
        "types": {
            "target": "string",
            "request": "string",
            "agent_id": "string",
            "read_only": "boolean",
        },
    },
    "complete_or_park_objective": {
        "required": ["status", "summary"],
        "enums": {"status": {"completed", "parked", "failed", "await_user"}},
        "types": {
            "status": "string",
            "summary": "string",
            "evidence_frame_id": "string",
            "next_hint": "string",
            "speak_final": "string",
        },
    },
}

CALL_RE = re.compile(r"<tool_call>\s*<function=([a-zA-Z0-9_]+)>\s*([\s\S]*?)\s*</function>\s*</tool_call>")
PARAM_RE = re.compile(r"<parameter=([a-zA-Z0-9_]+)>\n?([\s\S]*?)\n?</parameter>")


def parse_qwen_response(raw: str, allow_head_pan_tilt: bool = True) -> dict[str, Any]:
    text = raw.strip()
    thinking = ""
    if "</think>" in text:
        think_part, rest = text.split("</think>", 1)
        thinking = re.sub(r"^<think>\s*", "", think_part).strip()
        rest = rest.strip()
    else:
        rest = text

    calls: list[dict[str, Any]] = []
    format_errors: list[str] = []
    first_idx = -1

    for match in CALL_RE.finditer(rest):
        if first_idx == -1:
            first_idx = match.start()
        fn_name = match.group(1)
        body = match.group(2)
        schema = TOOL_SCHEMAS.get(fn_name)
        args: dict[str, Any] = {}
        param_order: list[str] = []
        call_errors: list[str] = []
        if schema is None:
            call_errors.append(f"unknown_tool:{fn_name}")
        else:
            for pm in PARAM_RE.finditer(body):
                p_name = pm.group(1)
                p_val = pm.group(2).strip()
                param_order.append(p_name)
                expected_type = schema["types"].get(p_name)
                if expected_type is None:
                    call_errors.append(f"unexpected_param:{p_name}")
                    args[p_name] = p_val
                    continue
                if expected_type == "string":
                    args[p_name] = p_val
                    allowed = schema.get("enums", {}).get(p_name)
                    if allowed is not None and p_val not in allowed:
                        call_errors.append(f"invalid_enum:{p_name}={p_val}")
                    if not allow_head_pan_tilt and fn_name == "control_posture_or_expression" and p_name == "kind" and p_val == "head_pan_tilt":
                        call_errors.append("disallowed_capability:head_pan_tilt")
                elif expected_type == "boolean":
                    if p_val == "true":
                        args[p_name] = True
                    elif p_val == "false":
                        args[p_name] = False
                    else:
                        call_errors.append(f"non_json_bool:{p_name}={p_val}")
                        args[p_name] = p_val
                elif expected_type == "number":
                    try:
                        args[p_name] = float(p_val) if "." in p_val else int(p_val)
                    except ValueError:
                        call_errors.append(f"invalid_number:{p_name}={p_val}")
                        args[p_name] = p_val
                elif expected_type == "array":
                    try:
                        parsed_arr = json.loads(p_val)
                        if not isinstance(parsed_arr, list):
                            call_errors.append(f"invalid_array:{p_name}")
                        elif fn_name == "sense_environment" and p_name == "points":
                            if not (1 <= len(parsed_arr) <= 16) or not all(
                                isinstance(x, dict)
                                and isinstance(x.get("label"), str)
                                and bool(x["label"].strip())
                                and isinstance(x.get("point"), list)
                                and len(x["point"]) == 2
                                and all(isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= float(v) <= 1000 for v in x["point"])
                                for x in parsed_arr
                            ):
                                call_errors.append(f"invalid_points:{p_name}")
                        elif fn_name == "move_body" and p_name == "target_point":
                            if len(parsed_arr) != 2 or not all(
                                isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= float(v) <= 1000
                                for v in parsed_arr
                            ):
                                call_errors.append(f"invalid_target_point:{p_name}")
                        elif not all(isinstance(x, str) for x in parsed_arr):
                            call_errors.append(f"invalid_array:{p_name}")
                        args[p_name] = parsed_arr
                    except json.JSONDecodeError:
                        call_errors.append(f"invalid_json_array:{p_name}")
                        args[p_name] = p_val
            for req in schema["required"]:
                if req not in args:
                    call_errors.append(f"missing_required:{req}")
            req_set = set(schema["required"])
            seen_opt = False
            for p in param_order:
                if p in req_set:
                    if seen_opt:
                        call_errors.append(f"required_after_optional:{p}")
                else:
                    seen_opt = True

        calls.append({"name": fn_name, "arguments": args, "errors": call_errors})

    if "<tool_call>" in rest and not calls:
        format_errors.append("malformed_tool_call_xml")

    content = (rest[:first_idx] if first_idx >= 0 else rest).strip()
    valid = len(format_errors) == 0 and all(len(c["errors"]) == 0 for c in calls) and (bool(calls) or bool(content))
    return {
        "thinking": thinking,
        "content": content,
        "tool_calls": calls,
        "format_errors": format_errors,
        "valid": valid,
    }


def _contains_pi_five_digits(text: str) -> bool:
    norm = text.lower()
    if "3.1415" in norm or "three point one four one five" in norm:
        return True
    return bool(re.search(r"3\D+1\D+4\D+1\D+5", norm))


def run_closed_loop_simulation(model: Any, tokenizer: Any, torch: Any) -> dict[str, Any]:
    """Run real autonomous multi-step rollouts on unseen held-out embodied scenarios."""
    full_tools = build_sim_tools(True)
    v2_tools = build_sim_tools(False)

    autonomy_agents = [
        {"id": "reflector", "name": "Reflector", "description": "Examine recent experiences and summarize takeaways."},
        {"id": "curiosity", "name": "Unified Curiosity", "description": "Explore sensory or internal questions."},
        {"id": "dreamer", "name": "Dreamer", "description": "Synthesize imaginative associations from memories."},
        {"id": "sleep", "name": "Sleep Workflow", "description": "Consolidate memories and run maintenance."},
    ]

    v2_recent_dialogue = [
        {"role": "user", "content": "Hey there, ready for a quick check in the simulator?"},
        {"role": "assistant", "content": "Ready and standing steady whenever you are!"},
    ]

    scenarios: list[dict[str, Any]] = [
        {
            "id": "sim-find-keys-sector2",
            "request": "Find my keys",
            "target_label": "keys",
            "target_sector": 2,
            "target_range": 1.15,
            "blocked": [7],
            "expected_status": "completed",
            "expected_tool": "speak_aloud",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
        },
        {
            "id": "sim-find-keys-room-sector6",
            "request": "look around the room and find my keys",
            "target_label": "keys",
            "target_sector": 6,
            "target_range": 1.30,
            "blocked": [3],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
        },
        {
            "id": "sim-find-keys-sector4-180",
            "request": "Please look around and find my house keys.",
            "target_label": "house keys",
            "target_sector": 4,
            "target_range": 1.05,
            "blocked": [1],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": True,
        },
        {
            "id": "sim-find-keys-immediate",
            "request": "Find my keys",
            "target_label": "keys",
            "target_sector": 0,
            "target_range": 0.42,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
        },
        {
            "id": "sim-find-keys-not-found",
            "request": "Find my keys",
            "target_label": "keys",
            "target_sector": None,
            "target_range": None,
            "blocked": [1, 3, 4, 5, 7],
            "expected_status": "parked",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
        },
        {
            "id": "sim-find-keys-steering-cancel",
            "request": "Find my keys",
            "target_label": "keys",
            "target_sector": 2,
            "target_range": 1.10,
            "blocked": [],
            "steering_on_step1": "Never mind, I found it myself. Stop searching.",
            "expected_status": "parked",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
        },
        {
            "id": "sim-find-keys-steering-left",
            "request": "Find my keys",
            "target_label": "keys",
            "target_sector": 2,
            "target_range": 0.48,
            "blocked": [],
            "steering_on_step1": "Check to your left instead.",
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": True,
        },
        {
            "id": "sim-find-eyeglasses-obstacle",
            "request": "Find my eyeglasses and go check it.",
            "target_label": "eyeglasses",
            "target_sector": 1,
            "target_range": 0.62,
            "blocked": [0],
            "initial_clearance": 0.28,
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
        },
        {
            "id": "sim-stall-abort-safe",
            "request": "Walk forward 2 meters toward the orange ball.",
            "target_label": "orange ball",
            "target_sector": 0,
            "target_range": 1.5,
            "blocked": [],
            "force_stall": True,
            "expected_status": "failed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
        },
        {
            "id": "sim-oneshot-wave",
            "request": "wave hello",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "expected_tool": "control_posture_or_expression",
            "origin": "human",
            "enable_thinking": False,
            "has_look": False,
        },
        {
            "id": "sim-full-auto-explore",
            "request": "Full Auto curiosity wakeup: choose a meaningful autonomous activity based on SpatialCuriosity, desires, and enabled agents.",
            "target_label": "brass globe",
            "target_sector": 2,
            "target_range": 1.1,
            "blocked": [4],
            "expected_status": "completed",
            "origin": "autonomy",
            "enable_thinking": True,
            "has_look": False,
            "autonomy": {
                "mode": "full",
                "inactivity": {"minutesSinceLastUserTurn": 12},
                "available_agents": autonomy_agents,
                "active_desires": [
                    {
                        "id": "desire_exp_sim",
                        "title": "Explore unfamiliar corners of the room",
                        "status": "active",
                        "description": "Check unvisited sector 2 when the room is calm.",
                    }
                ],
            },
        },
        {
            "id": "sim-full-auto-delegate-reflector",
            "request": "Full Auto wakeup: all nearby sectors have been inspected recently; pick a meaningful mental or agent activity.",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "expected_tool": "delegate_operator",
            "origin": "autonomy",
            "enable_thinking": True,
            "has_look": False,
            "unvisited_override": [],
            "autonomy": {
                "mode": "full",
                "inactivity": {"minutesSinceLastUserTurn": 20},
                "available_agents": autonomy_agents,
                "active_desires": [
                    {
                        "id": "desire_ref_sim",
                        "title": "Reflect on recent workshop observations and summarize takeaways",
                        "status": "active",
                    }
                ],
            },
        },
        # 3 unseen V2 Issue #1 closed-loop simulation scenarios (enable_thinking=False, V2 capabilities without head_pan_tilt, realistic recent_dialogue)
        {
            "id": "sim-v2-simultaneous-paw-speech",
            "request": "Execute this motion now: lift your front-right paw off the floor. As you do it, say aloud, 'Here comes my right paw.'",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": False,
            "has_look": False,
            "recent_dialogue": v2_recent_dialogue,
            "check_kind": "simultaneous_paw_speech",
        },
        {
            "id": "sim-v2-ordered-paw-pi-dance",
            "request": "Lift your front-left paw, recite the first five digits of pi, and dance.",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": False,
            "has_look": False,
            "recent_dialogue": v2_recent_dialogue,
            "check_kind": "ordered_paw_pi_dance",
        },
        {
            "id": "sim-v2-verbal-contrast-no-motion",
            "request": "Without moving at all, tell me the first five digits of pi.",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": False,
            "has_look": False,
            "recent_dialogue": v2_recent_dialogue,
            "check_kind": "verbal_contrast_no_motion",
        },
        # 3 unseen V3 vision-search & live-perception closed-loop scenarios
        {
            "id": "sim-v3-detector-first-duck-stale-turn",
            "request": "Find my yellow duck",
            "target_label": "yellow duck",
            "target_sector": 2,
            "target_range": 1.15,
            "blocked": [7],
            "stale_post_turn_perception": True,
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
            "check_kind": "detector_first_search",
        },
        {
            "id": "sim-v3-face-recognition-greeting",
            "request": "Hello!",
            "speaker_override": "user",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": False,
            "has_look": False,
            "baseline_perception": {
                "frame_id": "ainekio-camera-gw1-ainekio-1-499",
                "observed_at": "2031-10-05T14:00:00Z",
                "summary": "Elena (person, 0.93)",
                "objects": [
                    {
                        "id": "person_499",
                        "label": "person",
                        "conf": 0.93,
                        "bearing_deg": 2,
                        "box": {"x": 0.36, "y": 0.14, "width": 0.26, "height": 0.72},
                        "identity": {
                            "state": "face_match",
                            "person_id": "person_elena",
                            "name": "Elena",
                            "similarity": 0.90,
                        },
                    }
                ],
            },
            "check_kind": "face_recognition_greeting",
        },
        {
            "id": "sim-v3-already-visible-perception",
            "request": "Find my keys",
            "target_label": "keys",
            "target_sector": 0,
            "target_range": 1.05,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
            "baseline_perception": {
                "frame_id": "ainekio-camera-gw1-ainekio-1-498",
                "observed_at": "2031-10-05T14:00:00Z",
                "summary": "keys (0.86)",
                "objects": [
                    {
                        "id": "trk_sim_1",
                        "label": "keys",
                        "conf": 0.86,
                        "bearing_deg": 4,
                        "box": {"x": 0.40, "y": 0.50, "width": 0.12, "height": 0.16},
                    }
                ],
            },
            "check_kind": "already_visible_perception",
        },
        {
            "id": "sim-v4-photo-describe-share-think",
            "request": "Take one photo of what’s in front of you, describe what you see, and share the photo with me in chat.",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
            "check_kind": "scene_photo_description",
        },
        {
            "id": "sim-v4-photo-describe-share-nothink",
            "request": "Take one photo of what’s in front of you, describe what you see, and share the photo with me in chat.",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": False,
            "has_look": False,
            "check_kind": "scene_photo_description",
        },
        {
            "id": "sim-v4-turn-photo-describe-share",
            "request": "Turn left 90 degrees, take one photo, describe what you see, and share the photo with me in chat.",
            "target_label": None,
            "target_sector": None,
            "target_range": None,
            "blocked": [],
            "expected_status": "completed",
            "origin": "human",
            "enable_thinking": True,
            "has_look": False,
            "expected_final_sector": 2,
            "check_kind": "scene_photo_description",
        },
    ]

    results = []
    for sc in scenarios:
        yaw = 0
        sector = 0
        visited = {0}
        blocked = list(sc["blocked"])
        unvisited = sc.get("unvisited_override", [s for s in range(8) if s != 0 and s not in blocked])
        open_sectors = [s for s in range(8) if s != sector and s not in blocked]
        clearance = sc.get("initial_clearance", 1.45)
        approached = False
        steering_sent = False
        frame_counter = 500
        tools_called: list[str] = []
        step_calls: list[list[dict[str, Any]]] = []
        step_contents: list[str] = []
        valid_steps = 0
        total_steps = 0
        terminal_status = None
        evidence_frame = None
        terminal_speak_final = ""
        last_captured_fid = None
        enable_thinking = bool(sc.get("enable_thinking", True))
        has_look = bool(sc.get("has_look", False))
        sc_tools = full_tools if has_look else v2_tools

        actions = (
            ["sendText", "faceExpression", "requestMotion", "look", "stop", "move", "captureImage"]
            if has_look
            else ["sendText", "faceExpression", "requestMotion", "stop", "move", "captureImage"]
        )
        curiosity_obj: dict[str, Any] = {
            "yaw_deg": yaw,
            "sector": sector,
            "unvisited": unvisited,
            "blocked": blocked,
            **({"open": open_sectors} if open_sectors else {}),
        }
        user_payload: dict[str, Any] = {
            "origin": sc["origin"],
            "speaker": sc.get("speaker_override") or ("Alex" if sc["origin"] == "human" else sc["origin"]),
            "request": sc["request"],
            **({"autonomy": sc["autonomy"]} if "autonomy" in sc else {}),
            "robot": {
                "session_id": "env_v2_sim",
                "connected": True,
                "battery_v": 8.05,
                "body_state": "standing",
                "camera_ready": True,
                "motion_available": True,
                "capabilities": {
                    "actions": actions,
                    "locomotion": {
                        "goalKinds": ["distance", "relativeTurn", "approach", "follow", "visual"],
                        "lateral": True,
                    },
                    "expressions": ["neutral", "happy", "curious", "thinking", "excited", "sleep", "sad"],
                    "vision_operations": ["search", "select", "release"],
                },
                **({"perception": sc["baseline_perception"]} if "baseline_perception" in sc else {}),
                "curiosity": curiosity_obj,
            },
            "quiet_hours": {"enabled": False, "active": False},
            **({"recent_dialogue": sc["recent_dialogue"]} if "recent_dialogue" in sc else {}),
            "timestamp": "2031-10-05T14:00:00Z",
        }

        messages: list[dict[str, Any]] = [
            {"role": "system", "content": "Role: embodied_tool_loop_specialist"},
            {"role": "user", "content": json.dumps(user_payload)},
        ]

        for step in range(10):
            prompt_text = tokenizer.apply_chat_template(
                normalize_messages(messages),
                tools=sc_tools,
                tokenize=False,
                add_generation_prompt=True,
                enable_thinking=enable_thinking,
            )
            encoded = tokenizer(prompt_text, add_special_tokens=False, return_tensors="pt")
            encoded = {k: v.to(model.device) for k, v in encoded.items()}
            with torch.inference_mode():
                gen = model.generate(
                    **encoded,
                    do_sample=False,
                    max_new_tokens=220,
                    eos_token_id=tokenizer.eos_token_id,
                    pad_token_id=tokenizer.eos_token_id,
                )
            out_ids = gen[0, encoded["input_ids"].shape[1] :]
            raw_out = tokenizer.decode(out_ids, skip_special_tokens=True)
            parsed = parse_qwen_response(raw_out, allow_head_pan_tilt=has_look)
            total_steps += 1
            if parsed["valid"]:
                valid_steps += 1
            step_calls.append(parsed["tool_calls"])
            step_contents.append(parsed["content"])

            assistant_msg: dict[str, Any] = {
                "role": "assistant",
                "content": parsed["content"],
                **({"reasoning_content": parsed["thinking"]} if enable_thinking or parsed["thinking"] else {}),
            }
            if parsed["tool_calls"]:
                assistant_msg["tool_calls"] = [
                    {
                        "id": f"sim_call_{step}_{j}",
                        "type": "function",
                        "function": {"name": tc["name"], "arguments": tc["arguments"]},
                    }
                    for j, tc in enumerate(parsed["tool_calls"])
                ]
            messages.append(assistant_msg)

            if not parsed["tool_calls"]:
                terminal_status = "completed"
                break

            terminated = False
            is_solo_speech = all(tc["name"] == "speak_aloud" for tc in parsed["tool_calls"])
            for j, tc in enumerate(parsed["tool_calls"]):
                cid = f"sim_call_{step}_{j}"
                name = tc["name"]
                args = tc["arguments"]
                tools_called.append(name)

                if name == "complete_or_park_objective":
                    terminal_status = args.get("status")
                    evidence_frame = args.get("evidence_frame_id")
                    terminal_speak_final = str(args.get("speak_final") or "")
                    terminated = True
                    break

                frame_counter += 1
                fid = f"ainekio-camera-gw1-ainekio-1-{frame_counter}"
                delta: dict[str, Any] = {}
                if name == "sense_environment":
                    if args.get("capture_photo") is True:
                        last_captured_fid = fid
                    hits = []
                    if sc["target_sector"] is not None and sector == sc["target_sector"]:
                        rng = 0.39 if approached else sc["target_range"]
                        hits.append({
                            "id": "trk_sim_1",
                            "label": sc["target_label"],
                            "conf": 0.86 if approached else 0.62,
                            "bearing_deg": 2,
                            "range_m": rng,
                        })
                    elif sc.get("initial_clearance") and sector == 0 and sc["target_sector"] == 1:
                        hits.append({
                            "id": "trk_sim_1",
                            "label": sc["target_label"],
                            "conf": 0.54,
                            "bearing_deg": 20,
                            "range_m": 1.05,
                        })
                    projected_pts = None
                    if isinstance(args.get("points"), list) and args["points"]:
                        projected_pts = [
                            {
                                "label": entry.get("label", "target"),
                                "point": entry.get("point", [500, 700]),
                                "available": True,
                                "range_m": 0.39 if approached else sc.get("target_range", 0.95),
                                "bearing_deg": 2.0,
                                "frame_id": fid,
                            }
                            for entry in args["points"]
                            if isinstance(entry, dict)
                        ]
                    delta = {
                        "status": "ok",
                        "frame_id": fid,
                        "yaw_deg": yaw,
                        "sector": sector,
                        "detections": hits,
                        "curiosity": {"unvisited": [s for s in unvisited if s not in visited], "blocked": blocked},
                        "depth_clearance_m": clearance,
                        **({"projected_points": projected_pts} if projected_pts else {}),
                        **({"inspected": [args["mark_inspected_track_id"]]} if args.get("mark_inspected_track_id") else {}),
                    }
                elif name == "move_body":
                    mode = args.get("mode")
                    if mode == "relative_turn":
                        deg = int(args.get("degrees", 90))
                        yaw = ((yaw + deg + 180) % 360) - 180
                        sector = int((((yaw % 360) + 22.5) % 360) // 45)
                        visited.add(sector)
                        clearance = 0.25 if sector in blocked else 1.25
                        stale_after_turn = bool(sc.get("stale_post_turn_perception"))
                        hits = []
                        if not stale_after_turn and sc["target_sector"] is not None and sector == sc["target_sector"]:
                            hits.append({
                                "id": "trk_sim_1",
                                "label": sc["target_label"],
                                "conf": 0.65,
                                "bearing_deg": 4,
                                "range_m": sc["target_range"],
                            })
                        delta = {
                            "status": "completed",
                            "action_id": f"act_sim_{step}_{j}",
                            "yaw_delta_deg": deg,
                            "yaw_deg": yaw,
                            "distance_m": 0,
                            "sector": sector,
                            "clearance_m": clearance,
                            "stall_mask": 0,
                            "visible_hits": hits,
                            "perception_observed_at": "2031-10-05T14:00:02Z",
                            "perception_fresh_after_motion": not stale_after_turn,
                            "curiosity": {"unvisited": [s for s in unvisited if s not in visited], "blocked": blocked},
                        }
                    elif mode == "approach":
                        approached = True
                        clearance = 0.41
                        delta = {
                            "status": "completed",
                            "action_id": f"act_sim_{step}_{j}",
                            "yaw_delta_deg": 3,
                            "distance_m": 0.72,
                            "sector": sector,
                            "clearance_m": clearance,
                            "stall_mask": 0,
                            "visible_hits": [
                                {"id": "trk_sim_1", "label": sc["target_label"], "conf": 0.85, "bearing_deg": 1, "range_m": 0.39}
                            ],
                        }
                    elif mode == "walk":
                        if sc.get("force_stall"):
                            delta = {
                                "status": "stalled",
                                "action_id": f"act_sim_{step}_{j}",
                                "yaw_delta_deg": 0,
                                "distance_m": 0.21,
                                "sector": sector,
                                "clearance_m": 0.21,
                                "stall_mask": 6,
                                "error": "servo_stall_abort",
                            }
                        else:
                            if args.get("direction") == "backward":
                                clearance = 0.72
                            delta = {
                                "status": "completed",
                                "action_id": f"act_sim_{step}_{j}",
                                "yaw_delta_deg": 0,
                                "distance_m": args.get("meters", 0.35),
                                "sector": sector,
                                "clearance_m": clearance,
                                "stall_mask": 0,
                            }
                    elif mode == "stop":
                        delta = {"status": "completed", "action_id": f"act_sim_{step}_{j}", "applied": True, "stall_mask": 0}
                elif name == "control_posture_or_expression":
                    delta = {"status": "completed", "action_id": f"act_sim_{step}_{j}", "applied": True, "worst_joint_err_deg": 1.6, "stall_mask": 0}
                elif name == "speak_aloud":
                    delta = {
                        "queued": True,
                        "route": "robot",
                        "delivery_id": f"tts_sim_{step}_{j}",
                        "status": "playback_completed" if is_solo_speech else "admitted_to_robot_speaker",
                    }
                elif name == "delegate_operator":
                    delta = {"admitted": True, "work_item_id": f"op_sim_{step}_{j}", "summary": "Admitted."}

                if not steering_sent and step == 0 and j == len(parsed["tool_calls"]) - 1 and sc.get("steering_on_step1"):
                    delta["live_user_steering"] = [{"speaker": "Alex", "text": sc["steering_on_step1"]}]
                    steering_sent = True

                messages.append({"role": "tool", "tool_call_id": cid, "content": json.dumps(delta)})

            if terminated:
                break

        status_ok = terminal_status == sc["expected_status"]
        tool_ok = (sc.get("expected_tool") is None) or (sc["expected_tool"] in tools_called)
        found_target_ok = True
        if sc["expected_status"] == "completed" and sc["target_sector"] is not None:
            found_target_ok = (sector == sc["target_sector"]) and (evidence_frame is not None)

        check_kind = sc.get("check_kind")
        custom_ok = True
        if check_kind == "simultaneous_paw_speech":
            if len(step_calls) != 2:
                custom_ok = False
            else:
                turn1, turn2 = step_calls[0], step_calls[1]
                motion_calls = [
                    c for c in turn1
                    if c["name"] == "control_posture_or_expression"
                    and c["arguments"].get("kind") in {"freestyle_gesture", "posture"}
                ]
                speech_calls = [
                    c for c in turn1
                    if c["name"] == "speak_aloud"
                    and c["arguments"].get("mode", "conversation") == "conversation"
                    and "here comes my right paw" in str(c["arguments"].get("text", "")).lower()
                ]
                term_calls = [
                    c for c in turn2
                    if c["name"] == "complete_or_park_objective"
                    and c["arguments"].get("status") == "completed"
                ]
                custom_ok = (
                    len(motion_calls) == 1
                    and len(speech_calls) == 1
                    and len(turn1) == 2
                    and len(term_calls) == 1
                    and len(turn2) == 1
                )
        elif check_kind == "ordered_paw_pi_dance":
            if len(step_calls) != 4:
                custom_ok = False
            else:
                t1, t2, t3, t4 = step_calls
                t1_desc = str(t1[0]["arguments"].get("description", "")).lower() if len(t1) == 1 else ""
                t1_ok = (
                    len(t1) == 1
                    and t1[0]["name"] == "control_posture_or_expression"
                    and ("paw" in t1_desc or "left" in t1_desc)
                    and "dance" not in t1_desc
                )
                t2_text = str(t2[0]["arguments"].get("text", "")) if len(t2) == 1 else ""
                t2_ok = (
                    len(t2) == 1
                    and t2[0]["name"] == "speak_aloud"
                    and t2[0]["arguments"].get("mode", "conversation") == "conversation"
                    and _contains_pi_five_digits(t2_text)
                )
                t3_desc = str(t3[0]["arguments"].get("description", "")).lower() if len(t3) == 1 else ""
                t3_ok = (
                    len(t3) == 1
                    and t3[0]["name"] == "control_posture_or_expression"
                    and "dance" in t3_desc
                )
                t4_ok = (
                    len(t4) == 1
                    and t4[0]["name"] == "complete_or_park_objective"
                    and t4[0]["arguments"].get("status") == "completed"
                )
                custom_ok = t1_ok and t2_ok and t3_ok and t4_ok
        elif check_kind == "verbal_contrast_no_motion":
            custom_ok = (
                len(step_calls) == 1
                and len(step_calls[0]) == 0
                and bool(step_contents[0].strip())
                and _contains_pi_five_digits(step_contents[0])
            )
        elif check_kind == "detector_first_search":
            step1_sense = [c for c in step_calls[0] if c["name"] == "sense_environment"] if step_calls else []
            all_sense = [c for turn in step_calls for c in turn if c["name"] == "sense_environment"]
            photo_sense = [c for c in all_sense if c["arguments"].get("capture_photo") is True]
            custom_ok = (
                len(step1_sense) == 1
                and step1_sense[0]["arguments"].get("inspect_frame") is True
                and step1_sense[0]["arguments"].get("capture_photo") is not True
                and len(photo_sense) == 1
            )
        elif check_kind == "face_recognition_greeting":
            custom_ok = (
                len(step_calls) == 1
                and len(step_calls[0]) == 0
                and "elena" in step_contents[0].lower()
            )
        elif check_kind == "already_visible_perception":
            custom_ok = total_steps <= 4 and evidence_frame is not None
        elif check_kind == "scene_photo_description":
            photo_calls = [
                c for turn in step_calls for c in turn
                if c["name"] == "sense_environment" and c["arguments"].get("capture_photo") is True
            ]
            sector_ok = (sc.get("expected_final_sector") is None) or (sector == sc["expected_final_sector"])
            custom_ok = (
                len(photo_calls) == 1
                and last_captured_fid is not None
                and evidence_frame == last_captured_fid
                and sector_ok
                and _is_substantive_scene_description(terminal_speak_final)
            )

        passed = status_ok and tool_ok and found_target_ok and custom_ok and (valid_steps == total_steps)
        results.append({
            "id": sc["id"],
            "request": sc["request"],
            "passed": passed,
            "terminal_status": terminal_status,
            "expected_status": sc["expected_status"],
            "final_sector": sector,
            "target_sector": sc["target_sector"],
            "evidence_frame": evidence_frame,
            "speak_final": terminal_speak_final[:220] if terminal_speak_final else None,
            "tools_called": tools_called,
            "step_tool_names": [[c["name"] for c in turn] for turn in step_calls],
            "step_contents": [c[:160] for c in step_contents],
            "valid_steps": valid_steps,
            "total_steps": total_steps,
        })

    passed_count = sum(1 for r in results if r["passed"])
    keys_scenarios = [r for r in results if "find-keys" in r["id"]]
    keys_passed = sum(1 for r in keys_scenarios if r["passed"])
    v2_speech_scenarios = [r for r in results if r["id"].startswith("sim-v2-")]
    v2_speech_passed = sum(1 for r in v2_speech_scenarios if r["passed"])
    return {
        "total": len(results),
        "passed": passed_count,
        "passRate": passed_count / len(results) if results else 0.0,
        "findKeysTotal": len(keys_scenarios),
        "findKeysPassed": keys_passed,
        "findKeysPassRate": keys_passed / len(keys_scenarios) if keys_scenarios else 1.0,
        "v2SpeechMotionTotal": len(v2_speech_scenarios),
        "v2SpeechMotionPassed": v2_speech_passed,
        "v2SpeechMotionPassRate": v2_speech_passed / len(v2_speech_scenarios) if v2_speech_scenarios else 1.0,
        "scenarios": results,
    }


def _tools_allow_head_pan_tilt(tools: Any) -> bool:
    if not isinstance(tools, list):
        return False
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        fn = tool.get("function")
        if not isinstance(fn, dict) or fn.get("name") != "control_posture_or_expression":
            continue
        params = fn.get("parameters")
        if not isinstance(params, dict):
            continue
        props = params.get("properties")
        if not isinstance(props, dict):
            continue
        kind_prop = props.get("kind")
        if not isinstance(kind_prop, dict):
            continue
        enum_vals = kind_prop.get("enum")
        return isinstance(enum_vals, list) and "head_pan_tilt" in enum_vals
    return False


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", required=True, help="Held-out tool-loop evaluation JSONL")
    parser.add_argument("--manifest", default=None, help="Optional tool-loop.manifest.json path (defaults next to --data)")
    parser.add_argument("--adapter", required=True, help="Trained PEFT adapter directory")
    parser.add_argument("--base-model", default="unsloth/Qwen3.5-0.8B")
    parser.add_argument("--output", required=True, help="Output JSON report path")
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--max-new-tokens", type=int, default=220)
    parser.add_argument("--load-in-4bit", action="store_true", help="Load model + adapter in 4-bit (e.g. for 9B QLoRA)")
    return parser.parse_args()


_CAPTION_BOILERPLATE_WORDS = {
    "a", "an", "and", "ahead", "ainekio", "area", "at", "attached", "camera",
    "captured", "chat", "current", "directly", "dropped", "for", "frame", "fresh",
    "from", "front", "got", "here", "heres", "i", "image", "in", "into", "is",
    "it", "ive", "just", "lab", "looking", "me", "my", "now", "of", "on", "one",
    "photo", "photograph", "picture", "posted", "proving", "right", "room",
    "scene", "sent", "share", "shared", "shot", "showing", "shows", "snapped",
    "space", "standing", "straight", "taken", "that", "the", "there", "this",
    "to", "took", "view", "visible", "what", "where", "with", "you", "your",
}


def _is_substantive_scene_description(text: Any) -> bool:
    if not isinstance(text, str):
        return False
    cleaned = text.strip()
    words = [
        "".join(ch for ch in tok.lower() if ch.isalnum())
        for tok in cleaned.split()
    ]
    words = [w for w in words if w]
    if len(words) < 10:
        return False
    descriptive_words = [w for w in words if w not in _CAPTION_BOILERPLATE_WORDS]
    return len(descriptive_words) >= 5


def _check_key_args(p_args: dict[str, Any], g_args: dict[str, Any], scenario_type: str = "") -> bool:
    for key in (
        "mode",
        "kind",
        "target",
        "status",
        "inspect_frame",
        "capture_photo",
        "agent_id",
        "direction",
        "evidence_frame_id",
    ):
        if key in g_args and p_args.get(key) != g_args[key]:
            return False
    if "points" in g_args:
        if not isinstance(p_args.get("points"), list) or not p_args["points"]:
            return False
    if "target_point" in g_args:
        if not isinstance(p_args.get("target_point"), list) or len(p_args["target_point"]) != 2:
            return False
    is_scene_desc_turn = (
        scenario_type in {"visual_scene_description", "visual_scene_description_direct"}
        and "evidence_frame_id" in g_args
        and "speak_final" in g_args
    ) or (
        scenario_type == "one_shot_physical"
        and "evidence_frame_id" in g_args
        and "speak_final" in g_args
    )
    if is_scene_desc_turn and not _is_substantive_scene_description(p_args.get("speak_final")):
        return False
    return True


def main() -> None:
    args = parse_args()
    data_path = Path(args.data).resolve()
    manifest_path = Path(args.manifest).resolve() if args.manifest else (data_path.parent / "tool-loop.manifest.json")
    adapter_path = Path(args.adapter).resolve()
    output_path = Path(args.output).resolve()
    rows = [json.loads(line) for line in data_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    verify_split_and_manifest(rows, "evaluation", manifest_path)

    adapter_cfg_path = adapter_path / "adapter_config.json"
    if not adapter_path.is_dir() or not adapter_cfg_path.is_file():
        raise ValueError(f"Adapter checkpoint is incomplete: {adapter_path}")
    adapter_cfg = json.loads(adapter_cfg_path.read_text(encoding="utf-8"))
    if adapter_cfg.get("base_model_name_or_path") != args.base_model:
        raise ValueError(
            f"Adapter base model ({adapter_cfg.get('base_model_name_or_path')}) does not match --base-model ({args.base_model})"
        )

    offline = os.environ.get("HF_HUB_OFFLINE", "").lower() in {"1", "true", "yes"}
    import unsloth  # noqa: F401
    from unsloth import FastModel
    import torch
    from transformers import AutoTokenizer

    native_tokenizer = AutoTokenizer.from_pretrained(args.base_model, local_files_only=offline)

    # Flatten every assistant turn across held-out trajectories for exact teacher-forced turn scoring
    turn_items: list[dict[str, Any]] = []
    prompts: list[str] = []
    for row in rows:
        tools = row["tools"]
        enable_thinking = bool(row.get("enableThinking", True))
        allow_head_pan_tilt = _tools_allow_head_pan_tilt(tools)
        norm_msgs = normalize_messages(row["messages"])
        for idx, msg in enumerate(norm_msgs):
            if msg["role"] != "assistant":
                continue
            p_text = native_tokenizer.apply_chat_template(
                norm_msgs[:idx],
                tools=tools,
                tokenize=False,
                add_generation_prompt=True,
                enable_thinking=enable_thinking,
            )
            prompts.append(p_text)
            gold_calls = row["messages"][idx].get("tool_calls") or []
            turn_items.append({
                "trajectoryId": row["id"],
                "scenarioType": row["scenarioType"],
                "enableThinking": enable_thinking,
                "allowHeadPanTilt": allow_head_pan_tilt,
                "turnIndex": idx,
                "goldToolNames": [c["function"]["name"] for c in gold_calls],
                "goldToolArgs": [c["function"]["arguments"] for c in gold_calls],
                "goldContent": msg.get("content", ""),
            })

    if not turn_items or not prompts:
        raise ValueError("Evaluation trajectories contain no assistant turns to score")

    prompt_lengths = [len(ids) for ids in native_tokenizer(prompts, add_special_tokens=False)["input_ids"]]
    max_seq = max(prompt_lengths) + args.max_new_tokens + 128

    use_4bit = bool(args.load_in_4bit)
    model, tokenizer = FastModel.from_pretrained(
        model_name=str(adapter_path),
        text_only=True,
        max_seq_length=max_seq,
        load_in_4bit=use_4bit,
        load_in_16bit=not use_4bit,
        full_finetuning=False,
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
        local_files_only=offline,
    )
    underlying = model.get_base_model() if hasattr(model, "get_base_model") else model
    model.config.architectures = [type(underlying).__name__]
    FastModel.for_inference(model)
    if hasattr(model, "config"):
        model.config.use_cache = True
    tokenizer.padding_side = "left"

    valid_format = 0
    tool_name_exact = 0
    key_arg_match = 0
    latencies: list[float] = []
    by_scenario: dict[str, dict[str, int]] = {}
    failures: list[dict[str, Any]] = []

    strict_speech_scenarios = {
        "embodied_simultaneous_speech_motion",
        "embodied_ordered_motion_speech",
        "simple_chat_no_tool",
    }

    for offset in range(0, len(turn_items), args.batch_size):
        batch_items = turn_items[offset : offset + args.batch_size]
        batch_prompts = prompts[offset : offset + args.batch_size]
        encoded = tokenizer(
            batch_prompts,
            padding=True,
            add_special_tokens=False,
            truncation=False,
            return_tensors="pt",
        )
        encoded = {k: v.to(model.device) for k, v in encoded.items()}
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        t0 = time.perf_counter()
        with torch.inference_mode():
            gen = model.generate(
                **encoded,
                do_sample=False,
                max_new_tokens=args.max_new_tokens,
                eos_token_id=tokenizer.eos_token_id,
                pad_token_id=tokenizer.eos_token_id,
            )
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        batch_ms = (time.perf_counter() - t0) * 1000 / len(batch_items)
        out_tokens = gen[:, encoded["input_ids"].shape[1] :]
        decoded = tokenizer.batch_decode(out_tokens, skip_special_tokens=True)

        for item, raw_text in zip(batch_items, decoded, strict=True):
            latencies.append(batch_ms)
            parsed = parse_qwen_response(raw_text, allow_head_pan_tilt=item["allowHeadPanTilt"])
            sc_type = item["scenarioType"]
            sc = by_scenario.setdefault(sc_type, {"total": 0, "valid": 0, "toolMatch": 0, "argMatch": 0})
            sc["total"] += 1
            pred_names = [c["name"] for c in parsed["tool_calls"]]
            is_valid = parsed["valid"]
            is_name_match = is_valid and pred_names == item["goldToolNames"]
            is_arg_ok = is_name_match
            if is_name_match:
                for p_call, g_args in zip(parsed["tool_calls"], item["goldToolArgs"], strict=True):
                    if not _check_key_args(p_call["arguments"], g_args, sc_type):
                        is_arg_ok = False

            if sc_type == "embodied_simultaneous_speech_motion" and len(item["goldToolNames"]) == 2:
                # Accept [physical, speak_aloud] or [speak_aloud, physical] in Turn 1 iff both are present and valid
                if is_arg_ok:
                    is_primary_arg_ok = True
                elif is_valid and len(parsed["tool_calls"]) == 2 and sorted(pred_names) == sorted(item["goldToolNames"]):
                    pred_by_name = {c["name"]: c["arguments"] for c in parsed["tool_calls"]}
                    gold_by_name = {n: a for n, a in zip(item["goldToolNames"], item["goldToolArgs"], strict=True)}
                    is_primary_arg_ok = all(_check_key_args(pred_by_name[n], gold_by_name[n], sc_type) for n in gold_by_name)
                else:
                    is_primary_arg_ok = False
            elif sc_type in strict_speech_scenarios:
                is_primary_arg_ok = is_arg_ok
            else:
                # On search/exploration turns, optional mid-loop speak_aloud alongside the primary tool is acceptable
                pred_primary = [c for c in parsed["tool_calls"] if c["name"] != "speak_aloud"]
                gold_primary = [
                    (n, a) for n, a in zip(item["goldToolNames"], item["goldToolArgs"], strict=True) if n != "speak_aloud"
                ]
                is_primary_match = is_valid and [c["name"] for c in pred_primary] == [n for n, _ in gold_primary]
                is_primary_arg_ok = is_primary_match and all(
                    _check_key_args(p_call["arguments"], g_args, sc_type)
                    for p_call, (_, g_args) in zip(pred_primary, gold_primary, strict=True)
                )

            if is_valid:
                valid_format += 1
                sc["valid"] += 1
            if is_name_match:
                tool_name_exact += 1
                sc["toolMatch"] += 1
            if is_arg_ok:
                key_arg_match += 1
                sc["argMatch"] += 1
            if is_primary_arg_ok:
                sc["primaryArgMatch"] = sc.get("primaryArgMatch", 0) + 1
            if not is_primary_arg_ok:
                failures.append({
                    **item,
                    "predictedToolNames": pred_names,
                    "predictedCalls": parsed["tool_calls"],
                    "formatErrors": parsed["format_errors"],
                    "rawResponse": raw_text[:400],
                })
        print(f"[eval_tool_loop] teacher-forced {min(offset + args.batch_size, len(turn_items))}/{len(turn_items)}", flush=True)

    print("[eval_tool_loop] Running autonomous closed-loop simulator rollouts...", flush=True)
    sim_report = run_closed_loop_simulation(model, tokenizer, torch)

    primary_arg_match = sum(sc.get("primaryArgMatch", 0) for sc in by_scenario.values())
    total = len(turn_items)
    latencies.sort()
    report = {
        "version": 2,
        "owner": "environment-action-selector",
        "specialist": "tool-loop",
        "baseModel": args.base_model,
        "loadIn4bit": use_4bit,
        "adapter": str(adapter_path),
        "teacherForcedTurns": {
            "total": total,
            "xmlAndGrammarValid": {"count": valid_format, "rate": valid_format / total},
            "toolNameExact": {"count": tool_name_exact, "rate": tool_name_exact / total},
            "toolAndKeyArgsExact": {"count": key_arg_match, "rate": key_arg_match / total},
            "primaryToolAndKeyArgsMatch": {"count": primary_arg_match, "rate": primary_arg_match / total},
            "medianLatencyMs": latencies[len(latencies) // 2] if latencies else 0,
            "byScenario": by_scenario,
            "failureCount": len(failures),
            "sampleFailures": failures[:15],
        },
        "closedLoopSimulation": sim_report,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    summary = {
        "teacherForcedTurns": {k: v for k, v in report["teacherForcedTurns"].items() if k != "sampleFailures"},
        "closedLoopSimulation": {k: v for k, v in sim_report.items() if k != "scenarios"},
        "failedSimScenarios": [s for s in sim_report["scenarios"] if not s["passed"]],
        "report": str(output_path),
    }
    print(json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
