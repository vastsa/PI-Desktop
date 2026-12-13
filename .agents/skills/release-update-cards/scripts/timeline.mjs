// Pure scheduling; the browser supplies cancellable waits, rendering and measurements.
export function segments(action, lang) {
  const source = action.text[lang];
  const parts = [...new Intl.Segmenter(lang, { granularity: action.unit }).segment(source)];
  // Keep whitespace and punctuation attached to the preceding word.
  if (action.unit === 'word') {
    const words = [];
    for (const part of parts) {
      if (part.isWordLike || !words.length) words.push(part.segment);
      else words[words.length - 1] += part.segment;
    }
    return words;
  }
  return parts.map(part => part.segment);
}

export function plan(scene, lang) {
  let cursor = 0;
  return scene.beats.map(beat => {
    const start = beat.at ?? cursor;
    if (start < cursor) throw new Error(beat.id + ': overlap or out of order in ' + lang);
    const gap = start - cursor;
    const units = beat.type ? segments(beat.type, lang) : [];
    const pressMs = beat.activate ? 180 : 0;
    const end = start + beat.moveMs + pressMs + units.length * (beat.type?.intervalMs[lang] ?? 0) + beat.holdMs;
    cursor = end;
    return { beat, gap, start, end, units };
  });
}

export async function perform(scene, lang, reduced, io) {
  if (reduced) {
    io.set(scene.reducedMotion.state);
    await io.frame(scene.reducedMotion.camera ?? {}, 0);
    await io.check(scene.reducedMotion.expect);
    io.event('reduced');
    return;
  }
  let state = {};
  for (const { beat, gap, units } of plan(scene, lang)) {
    if (gap) await io.wait(gap);
    io.event('enter', beat);
    state = { ...state, ...beat.state, ...(beat.type ? { [beat.type.field]: '' } : {}) };
    io.set(state);
    await io.frame(beat.camera, beat.moveMs);
    if (beat.pointer || beat.activate) io.point?.(beat.pointer ?? beat.activate);
    if (beat.activate) {
      io.event('press', beat);
      await io.wait(180);
      await io.activate(beat.activate);
    }
    if (beat.type) {
      let prefix = '';
      for (const unit of units) {
        await io.wait(beat.type.intervalMs[lang]);
        prefix += unit;
        io.set({ ...state, [beat.type.field]: prefix });
      }
      state = { ...state, [beat.type.field]: prefix };
      await io.frame(undefined, 0); // reflow from the full localized string
      io.checkText(prefix);
      io.event('typed', beat);
    }
    if (beat.underline) io.line?.(beat.underline);
    await io.check(beat.expect);
    io.event('hold', beat);
    await io.wait(beat.holdMs);
    await io.check(beat.expect);
    io.event('exit', beat);
  }
  io.event('done');
}
