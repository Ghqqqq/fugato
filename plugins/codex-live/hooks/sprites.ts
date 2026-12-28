// Written by scripts/sync-animals.mjs from Herdr Link's assets/scene.json. Change the drawings there.
export const inks: Record<'dark' | 'light', Record<string, string>> = {
  "dark": {
    "c": "#f3ece2",
    "d": "#8a4630",
    "f": "#66536a",
    "h": "#fff6e0",
    "k": "#241724",
    "l": "#e6e2fa",
    "n": "#f0b35a",
    "o": "#ee9355",
    "p": "#8d86cf",
    "q": "#655ea6",
    "s": "#c9b8c6",
    "w": "#ffe6cb"
  },
  "light": {
    "c": "#ded2e2",
    "d": "#8a4022",
    "f": "#594659",
    "h": "#fff6e0",
    "k": "#2b2130",
    "l": "#f3f0ff",
    "n": "#d98a22",
    "o": "#dc7436",
    "p": "#7a72bf",
    "q": "#5a5299",
    "s": "#b7a4be",
    "w": "#fff0dc"
  }
};
export const whole = {
  "claude": {
    "look": ["..o......o..", "..oo....oo..", "..oooooooo..", "..okooooko..", "..oowwwwoo..", "..owwkkwwo..", "...owwwwo...", "..ooowwooo.o", "..ooowwooooo", "..ddowwodd.."],
    "b": [".......o.o..", ".o.....oooo.", "oo.....okoow", "oo....ooowwk", ".oooooooowww", ".ooooooooow.", ".oooooooowo.", ".owwwwwooo..", "..oo...oo...", "..dd...dd..."],
    "rest": ["............", "............", "............", "............", "............", ".......o..o.", "..oooo.oooo.", ".ooooooodood", "ooooooooowwk", "ooowwwooowdd"]
  },
  "codex": {
    "look": ["...cccccc...", "..cccccccc..", "ffccccccccff", ".ffffffffff.", "..fhffffhf..", ".csffffffsc.", "ccscffffcscc", "ccccccccccss", ".cssssssssc.", "...ff..ff..."],
    "b": ["...cc.cc....", "..ccccccccc.", ".ccccccccff.", ".cccccccffff", "cccccccffhff", ".ccccccsffff", ".cccccccsff.", "..ssssssss..", "...ff..ff...", "...ff..ff..."],
    "rest": ["............", "............", "............", "............", "...cc.cc....", "..ccccccc...", ".ccccccccff.", "ccccccccffff", "cccccccsffff", ".sssssssssff"]
  },
  "agy": {
    "look": ["..p......p..", "..pppppppp..", ".plllppplllp", ".plkklplkklp", ".plkklplkklp", ".pplllnlllpp", ".qpllnnnllq.", ".qpllllllpq.", "..qpllllpq..", "...nn..nn..."],
    "b": ["............", "....pppp....", "...pkllkp...", ".qqplnnlpqq.", "qqqpllllpqqq", "qq..pllp..qq", "q....pp....q", "............", "............", "............"],
    "rest": ["............", "..p......p..", "..pppppppp..", ".pllllllllp.", ".plkkllkklp.", ".pllllnlllp.", ".qpllllllpq.", ".qpllllllpq.", "..qpllllpq..", "...nn..nn..."]
  }
};
export const small = {
  "claude": {
    "look": ["o....o", "oooooo", "okooko", "owkkwo", ".dwwd."],
    "a": ["...o.o", "o..ooo", "ooooko", ".owwow", ".d..d."],
    "b": ["...o.o", "o..ooo", "ooooko", ".owwow", "..dd.."],
    "rest": ["......", "......", "...o.o", "oooooo", "oowwdw"]
  },
  "codex": {
    "look": [".cccc.", "cccccc", "fhffhf", "cffffc", ".f..f."],
    "a": ["......", ".cccc.", "ccccff", "cccsff", ".f..f."],
    "b": ["......", ".cccc.", "ccccff", "cccsff", "..ff.."],
    "rest": ["......", "......", ".cccc.", "ccccff", "ccccsf"]
  },
  "agy": {
    "look": ["p....p", "pppppp", "pkllkp", "qlnnlq", ".n..n."],
    "a": ["q....q", "qppppq", "pkllkp", ".lnnl.", "..pp.."],
    "b": ["......", ".pppp.", "pkllkp", "qlnnlq", "q.pp.q"],
    "rest": ["......", "p....p", "pppppp", "pqllqp", ".n..n."]
  }
};
