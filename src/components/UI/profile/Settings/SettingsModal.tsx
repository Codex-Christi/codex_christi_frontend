'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { useAccountAccess } from '@/components/UI/Auth/AccountAccessContext';
import { useHistoryStateClose } from '@/lib/hooks/useHistoryStateClose';
import styles from './settings.module.css';

export type SettingsModalProps = {
  open: boolean;
  onRequestClose: () => boolean | void;
  title: string;
  description: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  busy?: boolean;
  step?: string;
  onSubmit?: () => void;
  focusBodyWhileBusy?: boolean;
  returnFocusTo?: () => HTMLElement | null;
};

export default function SettingsModal({
  open,
  onRequestClose,
  title,
  description,
  children,
  footer,
  wide,
  busy,
  step,
  onSubmit,
  focusBodyWhileBusy,
  returnFocusTo,
}: SettingsModalProps) {
  const accessible = useAccountAccess();
  const returnFocus = useRef<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (open && accessible && busy && focusBodyWhileBusy) body.current?.focus();
  }, [open, accessible, busy, focusBodyWhileBusy]);
  useHistoryStateClose({
    isOpen: open && accessible,
    historyKey: `__settingsDialog${id}`,
    onRequestClose: () => (busy ? false : onRequestClose() !== false),
  });

  return (
    <Dialog.Root
      open={open && accessible}
      onOpenChange={(next) => {
        if (!next && !busy) onRequestClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={`${styles.dialog} ${wide ? styles.wideDialog : ''}`}
          onOpenAutoFocus={() => {
            returnFocus.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const destination = returnFocusTo?.() ?? returnFocus.current;
            if (destination?.isConnected) destination.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <header className={styles.dialogHeader}>
            <button
              type='button'
              className={styles.iconButton}
              onClick={onRequestClose}
              disabled={busy}
              aria-label={`Close ${title.toLowerCase()}`}
            >
              <X size={18} />
            </button>
            <Dialog.Title className={styles.dialogTitle}>{title}</Dialog.Title>
            <span className={styles.stepMarker}>{step}</span>
          </header>
          <Dialog.Description className={styles.srOnly}>{description}</Dialog.Description>
          <form
            className={styles.form}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit?.();
            }}
          >
            <div
              ref={body}
              className={styles.dialogBody}
              tabIndex={busy && focusBodyWhileBusy ? 0 : undefined}
              role={busy && focusBodyWhileBusy ? 'region' : undefined}
              aria-label={busy && focusBodyWhileBusy ? title : undefined}
            >
              <fieldset disabled={busy} className={styles.formFields}>
                {children}
              </fieldset>
            </div>
            {footer && <footer className={styles.dialogFooter}>{footer}</footer>}
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
