/** Event-driven focus only: layout/resize changes never move a reader by themselves. */
export function createChatScroll(viewport: HTMLElement) {
  let readingHistory = false;
  let frame = 0;
  const nearEnd = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 8;
  const interrupt = () => { readingHistory = true; cancelAnimationFrame(frame); };
  const onPointerDown = (event: PointerEvent) => {
    if (event.offsetX >= viewport.clientWidth) interrupt();
  };
  const onKey = (event: KeyboardEvent) => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) interrupt();
  };
  const onScroll = () => {
    if (nearEnd()) readingHistory = false;
  };
  viewport.addEventListener("wheel", interrupt, { passive: true });
  viewport.addEventListener("touchmove", interrupt, { passive: true });
  viewport.addEventListener("pointerdown", onPointerDown, { passive: true });
  viewport.addEventListener("keydown", onKey);
  viewport.addEventListener("scroll", onScroll, { passive: true });
  return {
    schedule(target: HTMLElement | null, force = false, block: ScrollLogicalPosition = "start") {
      if (force) readingHistory = false;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!target?.isConnected || readingHistory) return;
        if (block === "start" && viewport.contains(target)) {
          viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 4;
          return;
        }
        target.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block });
      });
    },
    dispose() {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("wheel", interrupt);
      viewport.removeEventListener("touchmove", interrupt);
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("keydown", onKey);
      viewport.removeEventListener("scroll", onScroll);
    },
  };
}

/** Holds an answer-triggered focus until the next question's options exist in the DOM. */
export function createQuestionFocusGate() {
  let pendingQuestion = -1;
  return {
    afterAnswer(nextQuestion: number) {
      pendingQuestion = nextQuestion;
    },
    afterOptionsRender(currentQuestion: number, loading: boolean, optionCount: number) {
      if (pendingQuestion !== currentQuestion || loading || optionCount === 0) return false;
      pendingQuestion = -1;
      return true;
    },
  };
}
