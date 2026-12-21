/**
 * Page visibility without polling or animation frames: one `visibilitychange`
 * listener, and a read of `visibilityState` that costs nothing.
 *
 * A hidden page cannot show a plan card, and the read behind it is the only
 * reason this plugin talks to the server, so a hidden page stops asking.
 */
import { useEffect, useState } from "react";

function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => !documentHidden());

  useEffect(() => {
    const onChange = () => setVisible(!documentHidden());
    document.addEventListener("visibilitychange", onChange);
    // The page may have hidden between the first render and this effect.
    onChange();
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  return visible;
}
