import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';

import { AssistantLabel, AssistantStyles, Conversation, useHydrated } from './Conversation';

const LABEL = 'Асистент';
/** The buttons of the header that open its menu and its search (SiteHeader.tsx). */
const HEADER_BUTTONS = '.nav-toggle, .nav-search';
const PHONE = '(max-width: 760px)';
const OPEN_MENU = '.nav-toggle[aria-expanded="true"]';

/** The button on every page and the panel it opens. Without a script the button is a link to /assistant. */
export default function AssistantDock() {
  const hydrated = useHydrated();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();

  useEffect(() => {
    const dialog = panel.current;
    if (!open || !dialog) return;
    // On a phone the panel covers the whole screen, so the page behind it must be out of reach; on a wide
    // screen both can be used.
    const phone = window.matchMedia(PHONE);
    const show = () => {
      if (dialog.open) dialog.close();
      if (phone.matches) dialog.showModal();
      else dialog.show();
      heading.current?.focus();
    };
    show();
    phone.addEventListener('change', show);
    // Never open together with the menu, which keeps the keyboard to itself, or with the search.
    const giveWay = (event: MouseEvent) => {
      if ((event.target as Element).closest(HEADER_BUTTONS)) setOpen(false);
    };
    document.addEventListener('click', giveWay);
    return () => {
      phone.removeEventListener('change', show);
      document.removeEventListener('click', giveWay);
      // Who has gone on to something else keeps the focus there.
      const inside = dialog.contains(document.activeElement);
      dialog.close();
      if (inside) button.current?.focus();
    };
  }, [open]);

  const toggle = () => {
    // In the text version nothing covers this button while the menu is open.
    if (!open) document.querySelector<HTMLElement>(OPEN_MENU)?.click();
    setOpen(!open);
  };

  return (
    <>
      <AssistantStyles />
      {hydrated ? (
        <button
          ref={button}
          type="button"
          className="assistant-dock-button"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={id}
          onClick={toggle}
        >
          {LABEL}
        </button>
      ) : (
        <a className="assistant-dock-button" href="/assistant">
          {LABEL}
        </a>
      )}
      {/* It stays in the page while closed, so the conversation is still there when it opens again. */}
      {hydrated && (
        <dialog
          ref={panel}
          id={id}
          className="assistant-dock"
          aria-labelledby={`${id}-title`}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            setOpen(false);
          }}
          // The back gesture of a phone closes a modal dialog by itself. The event comes late, so it is not
          // about the panel that has been opened again in the meantime.
          onClose={(event) => {
            if (!event.currentTarget.open) setOpen(false);
          }}
        >
          <header>
            <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
              {LABEL}
            </h2>
            <Link to="/assistant" onClick={() => setOpen(false)}>
              На цяла страница
            </Link>
            <button type="button" aria-label="Затвори асистента" onClick={() => setOpen(false)}>
              ×
            </button>
          </header>
          <AssistantLabel />
          <div
            className="assistant-dock-body"
            // A link of an answer opens its page in place; on a phone the panel would stay on top of it.
            onClick={(event) => {
              const followed = event.defaultPrevented && (event.target as Element).closest('a');
              if (followed && window.matchMedia(PHONE).matches) setOpen(false);
            }}
          >
            <Conversation />
          </div>
        </dialog>
      )}
    </>
  );
}
