"""Terminal captures as SVG: span rows from capture.mjs, text set as JetBrains Mono outlines."""
import json, os, sys, unicodedata
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

FONTS = os.environ.get('MONO_FONTS', os.path.join(os.path.dirname(__file__), 'fonts'))
FACES = {(False, False): 'JetBrainsMono-Regular.ttf', (True, False): 'JetBrainsMono-Bold.ttf',
         (False, True): 'JetBrainsMono-Italic.ttf', (True, True): 'JetBrainsMono-Italic.ttf'}
_fonts = {}


def font(bold, italic):
    key = FACES[(bold, italic)]
    if key not in _fonts:
        _fonts[key] = TTFont(os.path.join(FONTS, key))
    return _fonts[key]


# Theme keys → colours: the terminal of Herdr Link's pasture, by night and in the morning.
PALETTE = {
    'dark': dict(bg='#1B1C30', frame='#363A66', bar='#22243C', text='#ECE9F7', subtle='#9A9AC0', inactive='#8485AC',
                 claude='#EE9355', success='#8FD3A8', error='#F5909C', warning='#FFC56B', suggestion='#B5B1EE',
                 diffAdded='#8FD3A8', diffRemoved='#F5909C', band='#2A2C4A', caption='#B9B6E2'),
    'light': dict(bg='#FBFAFF', frame='#D6D3E8', bar='#F1EFF9', text='#2B2140', subtle='#6B6590', inactive='#77729A',
                  claude='#C25A22', success='#2C7550', error='#C0353A', warning='#9C5700', suggestion='#5A5299',
                  diffAdded='#2C7550', diffRemoved='#C0353A', band='#ECE9F7', caption='#5B5480'),
}


class Glyphs:
    """Outline defs shared by one SVG; each (face, char) becomes a <path id> placed with <use>."""

    def __init__(self, size):
        self.size, self.defs, self.ids = size, [], {}

    def ref(self, ch, bold, italic):
        key = (ch, bold, italic)
        if key in self.ids:
            return self.ids[key]
        f = font(bold, italic)
        name = f.getBestCmap().get(ord(ch))
        s = self.size / f['head'].unitsPerEm
        gid = f'g{len(self.ids)}'
        if name is None:
            d = self.fallback(ch)
        else:
            pen = SVGPathPen(f.getGlyphSet())
            f.getGlyphSet()[name].draw(TransformPen(pen, (s, 0, 0, -s, 0, 0)))
            d = pen.getCommands()
        self.ids[key] = gid if d else None
        if d:
            self.defs.append(f'<path id="{gid}" d="{d}"/>')
        return self.ids[key]

    def fallback(self, ch):
        w, h = self.size * 0.6, self.size
        if ch == '↳':  # down then right, with an arrowhead
            x0, y0, y1, x1 = w * 0.28, -h * 0.66, -h * 0.28, w * 0.86
            t = h * 0.07
            return (f'M{x0 - t / 2:.2f} {y0:.2f}H{x0 + t / 2:.2f}V{y1 - t / 2:.2f}H{x1 - h * 0.12:.2f}V{y1 - h * 0.14:.2f}'
                    f'L{x1:.2f} {y1:.2f}L{x1 - h * 0.12:.2f} {y1 + h * 0.14:.2f}V{y1 + t / 2:.2f}H{x0 - t / 2:.2f}Z')
        return ''


def cells(ch):
    return 2 if unicodedata.east_asian_width(ch) in 'WF' else 1


def draw_rows(rows, g, x, y, cw, lh, pal, max_cols=None):
    """Draw span rows at (x, y) (y = top of first row). Returns svg fragments."""
    out = []
    base = lh * 0.74
    for r, row in enumerate(rows):
        col = 0
        by = y + r * lh + base
        for span in row:
            colour = span['c'] if span['c'].startswith('#') else pal.get(span['c'], pal['text'])
            if span['t'] and set(span['t']) <= {'▀', '▄'}:
                # The pixels of an animal, two to a cell. Drawn as areas, so that no seams show.
                wide, upper = len(span['t']) * cw, span['t'][0] == '▀'
                for tone, half in ((colour, 0 if upper else 1), (span.get('g'), 1)):
                    if tone and (tone is not colour or half != 1 or not upper):
                        out.append(f'<rect x="{x + col * cw:.2f}" y="{y + r * lh + half * lh / 2:.2f}" width="{wide:.2f}" '
                                   f'height="{lh / 2:.2f}" fill="{tone}" shape-rendering="crispEdges"/>')
                col += len(span['t'])
                continue
            for ch in span['t']:
                if max_cols is not None and col >= max_cols:
                    break
                if ch != ' ':
                    gid = g.ref(ch, span['b'] or ch == '❯', span['i'])
                    if gid:
                        out.append(f'<use href="#{gid}" x="{x + col * cw:.2f}" y="{by:.2f}" fill="{colour}"/>')
                col += cells(ch)
    return out


def rect(x, y, w, h, fill, rx=0, stroke=None):
    s = f' stroke="{stroke}"' if stroke else ''
    return f'<rect x="{x:.2f}" y="{y:.2f}" width="{w:.2f}" height="{h:.2f}" rx="{rx}" fill="{fill}"{s}/>'


def svg(w, h, title, defs, body):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.0f} {h:.0f}" width="{w:.0f}" height="{h:.0f}">'
            f'<title>{title}</title><defs>{"".join(defs)}</defs>{"".join(body)}</svg>\n')
