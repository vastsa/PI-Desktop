export type NavigationIntentController = {
  begin: () => number;
  snapshot: () => number;
  isCurrent: (intent: number) => boolean;
};

export function createNavigationIntentController(): NavigationIntentController {
  let current = 0;
  return {
    begin: () => {
      current += 1;
      return current;
    },
    snapshot: () => current,
    isCurrent: (intent) => intent === current,
  };
}
