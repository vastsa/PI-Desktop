import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export function SidebarProjectBody({ id, collapsed, children }: {
  id: string;
  collapsed: boolean;
  children: () => ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [retained, setRetained] = useState(!collapsed);
  useLayoutEffect(() => {
    if (!collapsed) {
      setRetained(true);
      return;
    }
    if (!retained) return;
    const fold = body.current?.getAnimations?.().find(animation =>
      animation instanceof CSSTransition && animation.transitionProperty === "grid-template-rows");
    if (!fold) {
      setRetained(false);
      return;
    }
    let current = true;
    const finish = () => { if (current) setRetained(false); };
    void fold.finished.then(finish, finish);
    return () => { current = false; };
  }, [collapsed, retained]);

  return (
    <div
      ref={body}
      id={id}
      className={`sidebar-session-group-body project ${collapsed ? "collapsed" : ""}`}
      role="region"
      aria-hidden={collapsed}
      inert={collapsed ? true : undefined}
    >
      <div className="sidebar-session-group-clip">
        {(!collapsed || retained) && <div className="sidebar-session-group-list">{children()}</div>}
      </div>
    </div>
  );
}
