import { useLayoutEffect, useState } from "react";
import type { StableTopic } from "./content/stable-0252";
import { StableComposerExample } from "./StableComposerExample";
import { StableWorkflowExamples } from "./StableWorkflowExamples";
import "../../styles/stable-examples.css";

type ExampleProps = { topic: StableTopic; zh: boolean };

// Times are relative to entering a card. The last frame stays visible.
const steps = {
  tasks: [1200, 3680],
  experts: [1200, 3260, 5780, 7640],
  budget: [1500, 2600],
  schedule: [1300, 3280],
};
const findChinese = [1320, 1540, 3420];
const findEnglish = [1210, 1320, 1430, 1540, 1650, 1760, 3640];

function useExampleStep({ topic, zh }: ExampleProps) {
  const times = topic === "find" ? (zh ? findChinese : findEnglish) : steps[topic];
  const [step, setStep] = useState(0);
  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timers: number[] = [];
    const clear = () => timers.forEach((timer) => window.clearTimeout(timer));
    const play = () => {
      clear();
      if (media.matches) {
        // Show a full query without simulating the previous-match action.
        setStep(topic === "find" ? times.length - 1 : times.length);
        return;
      }
      setStep(0);
      timers = times.map((time, index) => window.setTimeout(() => setStep(index + 1), time));
    };
    play();
    media.addEventListener("change", play);
    return () => {
      clear();
      media.removeEventListener("change", play);
    };
  }, [times, topic]);
  return step;
}

export function StableExampleFrame({ topic, zh, step }: ExampleProps & { step: number }) {
  return topic === "tasks" || topic === "experts"
    ? <StableComposerExample topic={topic} zh={zh} step={step} />
    : <StableWorkflowExamples kind={topic} zh={zh} step={step} />;
}

export function StableExamples(props: ExampleProps) {
  const step = useExampleStep(props);
  return <div className="stable-example" data-topic={props.topic} data-step={step} inert>
    <StableExampleFrame {...props} step={step} />
    <span className="stable-example-label">{props.zh ? "示例" : "Example"}</span>
  </div>;
}
