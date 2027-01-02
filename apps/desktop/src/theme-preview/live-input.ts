export interface LiveKeyEvent {
  code: string;
  key: string;
  ctrlKey?: boolean;
}

export type LiveKeyAction = 'space' | 'shift' | 'escape' | 'scale' | null;
export type LiveInputMode = 'design' | 'interact';

export function createLiveInput() {
  let mode: LiveInputMode = 'design';
  let temporary = false;
  let space = false;
  let pan = false;
  const intercepts = () => (mode === 'design') !== temporary;
  return {
    get panning() { return pan; },
    get interceptsPointer() { return intercepts(); },
    setMode(next: LiveInputMode) {
      if (next === mode) return;
      mode = next;
      temporary = space = pan = false;
    },
    keyDown(event: LiveKeyEvent, textTarget: boolean): LiveKeyAction {
      if (textTarget) return null;
      if (event.code === 'Space') {
        if (mode !== 'design') return null;
        space = true;
        return 'space';
      }
      if (event.key === 'Shift') { temporary = true; return 'shift'; }
      if (event.key === 'Escape' && mode === 'design') return 'escape';
      if (event.ctrlKey && ['0', '1'].includes(event.key)) return 'scale';
      return null;
    },
    keyUp(event: Pick<LiveKeyEvent, 'code' | 'key'>) {
      if (event.code === 'Space') space = false;
      if (event.key === 'Shift') temporary = false;
    },
    blur() { temporary = space = pan = false; },
    pointerDown(button: number): 'pan' | 'block' | 'pass' {
      if (space || button === 1) { pan = true; return 'pan'; }
      return intercepts() ? 'block' : 'pass';
    },
    pointerUp() { pan = false; },
  };
}

export type LiveInput = ReturnType<typeof createLiveInput>;
