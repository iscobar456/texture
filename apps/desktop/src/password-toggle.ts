/**
 * A Show/Hide button inside each password field named here (the API key field in Settings has its own beside it).
 * A shown password goes back to hidden when its form is submitted, its dialog closes, or `hide` is called.
 */
export function initPasswordToggles(ids: string[]) {
  const hiders = ids.map((id) => {
    const input = document.getElementById(id) as HTMLInputElement;
    const box = document.createElement("div");
    box.className = "pw";
    const button = document.createElement("button");
    button.type = "button"; // never the form's submit button
    button.className = "pw-toggle";
    input.replaceWith(box);
    box.append(input, button);

    const show = (on: boolean) => {
      input.type = on ? "text" : "password";
      button.textContent = on ? "Hide" : "Show";
      button.setAttribute("aria-label", on ? "Hide password" : "Show password");
      button.setAttribute("aria-pressed", String(on));
    };
    show(false);
    button.addEventListener("click", () => show(input.type === "password"));
    input.form?.addEventListener("submit", () => show(false));
    input.closest("dialog")?.addEventListener("close", () => show(false));
    return () => show(false);
  });
  return { hide: () => hiders.forEach((h) => h()) };
}
