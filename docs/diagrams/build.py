"""Draws how-it-works.svg. Run `python3 docs/diagrams/build.py` after changing what the guard does.

Standard library only. The output is plain SVG without web fonts or scripts, because GitHub shows
README images through <img>, which loads neither. It carries its own ground, so it stays readable in
GitHub's dark theme.
"""
from html import escape
from pathlib import Path

OUT_FILE = Path(__file__).parent / "how-it-works.svg"
GROUND, PANEL, LINE = "#FBFBF6", "#FFFFFF", "#E6E8DF"
INK, SECONDARY, MUTED = "#20231D", "#4A4D45", "#6F7268"
SPROUT, OLIVE, ERROR = "#B0D96C", "#66803B", "#C4271F"
HEADING = "Newsreader, Georgia, serif"
TEXT = "Geist, system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
MONO = "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
WIDTH, HEIGHT = 1000, 690
LINE_HEIGHT = 20
COLUMNS = [40, 365, 690]
BOX_WIDTH = 270
PAD = 18


def text(x, y, content, color=INK, size=14, weight=400, family=TEXT, anchor="start"):
    return f'<text x="{x}" y="{y}" font-family="{family}" font-size="{size}" font-weight="{weight}" fill="{color}" text-anchor="{anchor}">{escape(content)}</text>'


def panel(x, y, height, title, lines, border=LINE, border_width=1, fill=PANEL, width=BOX_WIDTH, title_color=INK, line_color=SECONDARY):
    """A titled box. A line that starts with `$ ` is set in the monospace face, without the prefix."""
    parts = [
        f'<rect x="{x}" y="{y}" width="{width}" height="{height}" rx="12" fill="{fill}" stroke="{border}" stroke-width="{border_width}"/>',
        text(x + PAD, y + 30, title, title_color, 16, 600),
    ]
    for index, line in enumerate(lines):
        is_code = line.startswith("$ ")
        parts.append(text(x + PAD, y + 56 + index * LINE_HEIGHT, line.removeprefix("$ "), line_color, 12.5 if is_code else 14, 400, MONO if is_code else TEXT))
    return "".join(parts)


def arrow(path, color=SECONDARY):
    marker = {SECONDARY: "arrow", OLIVE: "arrow-olive", ERROR: "arrow-error"}[color]
    return f'<path d="{path}" fill="none" stroke="{color}" stroke-width="1.5" marker-end="url(#{marker})"/>'


def arrow_head(name, color):
    return f'<marker id="{name}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="{color}"/></marker>'


branch_y, main_y, result_y = 142, 340, 560
branch_height, main_height, result_height = 120, 164, 90
left, middle, right = COLUMNS
middle_center, right_center = middle + BOX_WIDTH / 2, right + BOX_WIDTH / 2
gap_start = lambda column: column + BOX_WIDTH + 4
parts = [
    f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {WIDTH} {HEIGHT}" width="{WIDTH}" role="img" aria-label="How git-trunk-guard decides whether main may move">',
    f'<defs>{arrow_head("arrow", SECONDARY)}{arrow_head("arrow-olive", OLIVE)}{arrow_head("arrow-error", ERROR)}</defs>',
    f'<rect width="{WIDTH}" height="{HEIGHT}" rx="12" fill="{GROUND}"/>',
    text(40, 52, "Main moves only to a checked commit", INK, 28, 500, HEADING),
    text(40, 80, "The check runs once, on a branch. Git looks for its marker every time main is about to move.", SECONDARY, 15),
    text(40, 124, "On a branch", MUTED, 14, 500),
    panel(left, branch_y, branch_height, "Commit your work", ["Any branch or worktree.", "The guard leaves it alone."]),
    panel(middle, branch_y, branch_height, "Run the check", ["$ git-trunk-guard mark", "Runs your command on this", "commit, in a clean tree."]),
    panel(right, branch_y, branch_height, "Marker for that commit", ["$ .git/git-trunk-guard/", "$ markers/<sha>.ok", "A new commit has none."], border=SPROUT, fill=SPROUT, line_color=INK),
    arrow(f"M{gap_start(left)} {branch_y + 60}H{middle - 6}"),
    arrow(f"M{gap_start(middle)} {branch_y + 60}H{right - 6}"),
    text((middle + BOX_WIDTH + right) / 2, branch_y + 50, "green", SECONDARY, 13, anchor="middle"),
    text(40, main_y - 18, "On main", MUTED, 14, 500),
    panel(left, main_y, main_height, "Anyone moves main", ["commit, merge, rebase, reset,", "cherry-pick, update-ref, push", "From an agent, a terminal,", "an IDE button or a script."]),
    panel(middle, main_y, main_height, "Git runs the hook first", ["$ reference-transaction", "before a local ref moves", "$ pre-push", "before a push leaves"], border=OLIVE, border_width=2),
    panel(right, main_y, main_height, "One of these must hold", ["The commit has a marker.", "It is a clean merge of a", "marked branch into main.", "The remote's main already", "has it (a pull)."]),
    arrow(f"M{gap_start(left)} {main_y + 82}H{middle - 6}"),
    arrow(f"M{gap_start(middle)} {main_y + 82}H{right - 6}"),
    arrow(f"M{right_center} {branch_y + branch_height + 4}V{main_y - 6}", OLIVE),
    text(right_center + 12, main_y - 32, "looked up by SHA", OLIVE, 13, 500),
    panel(middle, result_y, result_height, "No: refused", ["Main stays where it was."], border=ERROR, title_color=ERROR),
    panel(right, result_y, result_height, "Yes: main moves", ["Nothing else to do."], border=SPROUT, border_width=2),
    arrow(f"M{right_center} {main_y + main_height + 4}V{result_y - 6}"),
    arrow(f"M{right + 60} {main_y + main_height + 4}V{main_y + main_height + 28}H{middle_center}V{result_y - 6}", ERROR),
    "</svg>",
]
OUT_FILE.write_text("\n".join(parts) + "\n", encoding="utf-8")
