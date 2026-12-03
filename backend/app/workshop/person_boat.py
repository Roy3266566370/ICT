"""Standard person–boat experiment for the canvas rule sandbox."""

import re


_TITLE = "人船模型"
_PROMPT = "忽略水平外力，演示人从船尾向船头走时，人和船相对岸的位移以及系统质心守恒"
_SUMMARY = "调节人和船的质量、人在船上走的距离，观察两者相对岸的位移和固定的系统质心。"
FORGE_PROMPT = f"{_TITLE}：{_PROMPT}。 {_SUMMARY}"


def is_standard_request(prompt: str) -> bool:
    return bool(re.fullmatch(
        r"(?:请)?(?:(?:帮|给)我)?(?:生成|创建|搭建|搭|做|模拟|演示)?(?:一个|一下)?"
        r"人\s*[—–－-]?\s*船(?:系统)?(?:的)?(?:模型|问题)?(?:实验|演示)?[。！!？?]*",
        prompt.strip(),
    ))


def rule_spec() -> dict:
    return {
        "title": _TITLE, "prompt": _PROMPT, "summary": _SUMMARY, "preferredView": "shapes",
        "inputs": [], "outputs": [{"id": "out", "label": "人船运动", "kind": "customFrames"}],
    }


def rule_payload() -> dict:
    return {
        **rule_spec(),
        "controls": [
            {"key": "personMass", "label": "人的质量 (kg)", "value": 60, "min": 10, "max": 150, "step": 1},
            {"key": "boatMass", "label": "船的质量 (kg)", "value": 120, "min": 20, "max": 300, "step": 1},
            {"key": "distance", "label": "人在船上走的距离 (m)", "value": 3, "min": 0, "max": 6, "step": 0.1},
        ],
        "code": """function run({ params }) {
  const personMass = Math.max(1, params.personMass);
  const boatMass = Math.max(1, params.boatMass);
  const distance = Math.max(0, Math.min(6, params.distance));
  const totalMass = personMass + boatMass;
  const boatStart = 3.5;
  const personStart = 0.5;
  const center = (personMass * personStart + boatMass * boatStart) / totalMass;
  const px = x => 190 + 24 * x;
  const frames = [];
  for (let i = 0; i <= 20; i += 1) {
    const walked = distance * i / 20;
    const boat = -personMass / totalMass * walked;
    const person = walked + boat;
    const stern = px(boat);
    const bow = px(boat + 7);
    const x = px(personStart + person);
    frames.push({
      title: "人船模型 · 行走进度 " + i * 5 + "%",
      summary: "相对岸的人位移 " + person.toFixed(2) + " m，船位移 " + boat.toFixed(2) + " m，系统质心保持不动。",
      shapes: { viewBox: [400, 170], items: [
        { kind: "rect", x: 12, y: 103, w: 376, h: 34, fill: "#e3eff9" },
        { kind: "polygon", points: [[stern, 90], [bow, 90], [bow - 16, 115], [stern + 16, 115]], fill: "#376895" },
        { kind: "line", x1: px(center), x2: px(center), y1: 35, y2: 125, stroke: "#ad661b", strokeWidth: 2 },
        { kind: "text", x: px(center), y: 28, text: "系统质心", anchor: "middle", fill: "#ad661b" },
        { kind: "circle", cx: x, cy: 60, r: 7, fill: "#27384b" },
        { kind: "line", x1: x, x2: x, y1: 67, y2: 87, stroke: "#27384b", strokeWidth: 4 },
        { kind: "text", x: 24, y: 153, text: "人 " + person.toFixed(2) + " m    船 " + boat.toFixed(2) + " m", fill: "#27384b" },
      ] },
    });
  }
  const boatDisplacement = -personMass / totalMass * distance;
  const personDisplacement = distance + boatDisplacement;
  const centerDisplacement = (personMass * personDisplacement + boatMass * boatDisplacement) / totalMass;
  return { data: { outputs: { out: true }, boatDisplacement, personDisplacement, centerDisplacement }, frames };
}""",
    }
