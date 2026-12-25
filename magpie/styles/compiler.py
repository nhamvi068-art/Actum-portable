"""服务端风格编译器：移植自参考代码 compileStyleRequest。

把提示词中的 @风格名 展开为全维度风格限制文本，并给出应前置注入的
风格参考图列表与图号偏移。纯函数，不碰数据库（查库在 task_queue 层）。
"""

from __future__ import annotations

import re


def _esc(name: str) -> str:
    return re.sub(r"[.*+?^${}()|[\]\\]", r"\\\g<0>", str(name or ""))


def find_style_names(prompt: str, known_names):
    """按出现位置返回命中的风格名（已知名单内），长名优先仅用于剥离顺序。"""
    text = str(prompt or "")
    hits = []
    for name in known_names or []:
        if not name:
            continue
        m = re.search(r"@" + _esc(name) + r"(?=$|[\s，。、；:：,.!?;]|$)", text)
        if m:
            hits.append((m.start(), name))
        else:
            # 兜底：无词界要求时也算命中（中文名常紧贴标点）
            idx = text.find("@" + name)
            if idx >= 0:
                hits.append((idx, name))
    hits.sort()
    seen = []
    for _, n in hits:
        if n not in seen:
            seen.append(n)
    return seen


def strip_style_mentions(prompt: str, known_names) -> str:
    text = str(prompt or "")
    for name in sorted(known_names or [], key=len, reverse=True):
        if name:
            text = re.sub(r"@" + _esc(name) + r"\s*", "", text)
    return text.strip()


def compile_style_request(raw_prompt, style_kit, user_ref_count=0,
                          runtime_locks=None, runtime_strength=None,
                          override_config=None, known_names=None):
    prompt = str(raw_prompt or "")
    kit = style_kit or {}
    name = str(kit.get("name") or "")
    clean = strip_style_mentions(prompt, known_names or [name])
    # known_names 里若有别的风格名也已被剥掉，只保留首个命中的 kit 展开。

    lock_profile = kit.get("lockProfile") if isinstance(kit.get("lockProfile"), dict) else {}
    locks = dict(lock_profile.get("locks") or {})
    if isinstance(runtime_locks, dict):
        locks.update(runtime_locks)
    for k in ("composition", "lighting", "material", "adaptiveLayout", "colors", "typography",
              "fidelity", "furniture", "atmosphere", "background", "render"):
        locks.setdefault(k, True)
    strength = runtime_strength or lock_profile.get("strength") or "BALANCED"

    adaptive = kit.get("adaptiveLayout") if isinstance(kit.get("adaptiveLayout"), dict) else {}
    is_pure = adaptive.get("mode") == "pure_visual_no_text"
    guidelines = kit.get("guidelines") if isinstance(kit.get("guidelines"), dict) else {}
    colors = kit.get("colors") or []
    refs = (kit.get("references") or [])[:5]
    typography = kit.get("typography") if isinstance(kit.get("typography"), dict) else {}

    role_lines = []
    for j in range(int(user_ref_count or 0)):
        role_lines.append(
            "- Image %d [SUBJECT / BASE IMAGE]: 这是用户要修改的主图（图一、图二依次对应）；"
            "严格保持此图主体的几何轮廓与品牌标识，仅按下方风格系统重绘光照、质感与氛围。"
            "用户所说的「改图一」指的就是这张图。" % (j + 1))
    _offset = int(user_ref_count or 0)
    for i in range(len(refs)):
        role_lines.append(
            "- Image %d [STYLE REFERENCE ONLY，不要修改这张图]: "
            "仅提取镜头美学、光影影调、物理材质、色板及自适应版式留白语言；"
            "严格剥离内容，严禁复刻其中的具体商品或旧文案，也不要把生成结果改成这张图的样子。"
            % (_offset + i + 1))

    cfg = dict(kit.get("apiDefaults") or {})
    if isinstance(override_config, dict):
        cfg.update(override_config)

    _instr = str(kit.get("instruction") or guidelines.get("instruction") or "").strip()
    if _instr:
        _simple = [
            "[STYLE: @%s]" % name,
            "1. IMAGE ROLES:\n" + "\n".join(role_lines),
            "2. STYLE INSTRUCTION（严格按此整段指令执行，图片为风格参考）:\n%s" % _instr,
            "[USER NEW SUBJECT & SCENE]\n%s" % clean,
        ]
        return {
            "prompt": "\n\n".join(x for x in _simple if x),
            "cleanPrompt": clean,
            "styleRefs": [{"kind": "id", "value": str(r.get("imageId"))}
                          for r in refs if isinstance(r, dict) and r.get("imageId") not in (None, "")],
            "styleId": kit.get("id") or "",
            "styleName": name,
            "apiDefaults": cfg,
        }
    sections = [
        "[PRIVATE STYLE SYSTEM LOCK: @%s (%s %s) | INTENSITY: %s]" % (
            name, kit.get("id") or "", kit.get("version") or "v1.0", strength),
        "1. IMAGE ROLE ISOLATION & CONTENT DECOUPLING:\n" + "\n".join(role_lines),
    ]
    if locks.get("fidelity") and guidelines.get("sceneFidelity"):
        sections.append("1.5 SCENE FIDELITY & REDRAW BOUNDARY:\n%s" % guidelines["sceneFidelity"])
    if locks.get("composition") and guidelines.get("cameraAndComposition"):
        sections.append("2. CAMERA & COMPOSITION AESTHETICS:\n%s" % guidelines["cameraAndComposition"])
    if locks.get("lighting") and guidelines.get("lightingAndTone"):
        sections.append("3. LIGHTING & TONAL SYSTEM:\n%s" % guidelines["lightingAndTone"])
    if locks.get("material") and guidelines.get("materialAndTexture"):
        sections.append("4. MATERIAL & MICRO-TEXTURE FIDELITY:\n%s" % guidelines["materialAndTexture"])
    if locks.get("adaptiveLayout"):
        mode_text = (
            "PURE VISUAL ONLY (纯摄影构图自适应，严禁主动添加文字或角标)"
            if is_pure else
            "AUTONOMOUS ADAPTATION FROM REFERENCES (依据参考图自主匹配最契合新主体与文案的构图、留白与字图层级)")
        anti = "文字与元素绝不遮挡主体核心轮廓" if adaptive.get("antiOverlap", True) else "标准"
        sections.append(
            "5. ADAPTIVE LAYOUT & VISUAL HIERARCHY (NB3 自适应匹配):\n"
            "- Mode: %s\n- Anti-Overlap: %s\n- Rules: %s" % (
                mode_text, anti, guidelines.get("adaptiveLayoutAndRhythm") or ""))
    if locks.get("colors") and colors:
        sections.append(
            "6. COLOR GRADING & STRICT HEX PALETTE:\n- HEX Anchors: %s\n- Grading Rules: %s" % (
                ", ".join(str(c) for c in colors), guidelines.get("colorGradingRules") or ""))
    if locks.get("furniture") and guidelines.get("furnitureArchitecture"):
        sections.append("6.5 FURNITURE & ARCHITECTURE STYLE:\n%s" % guidelines["furnitureArchitecture"])
    if locks.get("atmosphere") and guidelines.get("atmosphereMood"):
        sections.append("6.6 ATMOSPHERE, MOOD & CLEANLINESS:\n%s" % guidelines["atmosphereMood"])
    if locks.get("background") and guidelines.get("backgroundHandling"):
        sections.append("6.7 BACKGROUND HANDLING:\n%s" % guidelines["backgroundHandling"])
    if locks.get("render") and guidelines.get("renderSignature"):
        sections.append("6.8 OVERALL RENDER SIGNATURE:\n%s" % guidelines["renderSignature"])
    if locks.get("typography") and typography.get("enabled") and not is_pure:
        sections.append(
            "7. TYPOGRAPHY LOCK:\n- Font: %s\n- Hierarchy: %s\n- Rules: %s" % (
                typography.get("fontFamily") or "", typography.get("titleWeight") or "",
                typography.get("rules") or ""))
    guard = []
    if guidelines.get("positiveGuardrails"):
        guard.append("- Positive: %s" % guidelines["positiveGuardrails"])
    if kit.get("avoidRules"):
        guard.append("- Strictly Avoid: %s" % kit["avoidRules"])
    if guard:
        sections.append("8. GUARDRAILS & STRICT NEGATIVE AVOIDANCE:\n" + "\n".join(guard))
    sections.append("[USER NEW SUBJECT & SCENE]\n%s" % clean)

    return {
        "prompt": "\n\n".join(s for s in sections if s),
        "cleanPrompt": clean,
        "styleRefs": [{"kind": "id", "value": str(r.get("imageId"))}
                      for r in refs if isinstance(r, dict) and r.get("imageId") not in (None, "")],
        "styleId": kit.get("id") or "",
        "styleName": name,
        "apiDefaults": cfg,
    }
