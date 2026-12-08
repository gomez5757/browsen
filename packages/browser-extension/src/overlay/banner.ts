/** Render in the extension popup. A missing token hides the controls and clears the previous token. */
export function renderHandover(
  section: HTMLElement,
  token: string | undefined,
  instructions: string,
  continueLabel: string,
): void {
  section.hidden = token === undefined;
  section.querySelector('p')!.textContent = instructions;
  const button = section.querySelector('button')!;
  button.textContent = continueLabel;
  button.dataset.token = token ?? '';
}
