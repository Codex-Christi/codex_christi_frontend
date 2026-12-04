'use client';

import { useMemo, useState } from 'react';
import en from 'react-phone-number-input/locale/en';
import { getCountries } from 'react-phone-number-input/input';
import { Check, ChevronDown } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/UI/primitives/popover';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/UI/primitives/command';
import styles from './settings.module.css';

export function countryLabel(value?: string | null) {
  if (!value) return '';
  return en[value as keyof typeof en] || value;
}

export default function CountryField({
  value,
  onChange,
  disabled,
  invalid,
  describedBy,
  id,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  id: string;
}) {
  const [open, setOpen] = useState(false);
  const countries = useMemo(
    () =>
      getCountries()
        .map((code) => ({ code, name: en[code] }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [],
  );
  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          id={id}
          type='button'
          role='combobox'
          className={`${styles.input} ${styles.countryTrigger}`}
          disabled={disabled}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          aria-label={`Nationality: ${countryLabel(value) || 'Not set'}`}
          aria-haspopup='listbox'
          aria-expanded={open}
          aria-controls={`${id}-list`}
        >
          <span>{countryLabel(value) || 'Select country'}</span>
          <ChevronDown aria-hidden='true' />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align='start'
        sideOffset={6}
        collisionPadding={18}
        className={styles.countryPopover}
        onEscapeKeyDown={(event) => {
          event.stopPropagation();
        }}
      >
        <Command className={styles.countryCommand}>
          <CommandInput placeholder='Search country…' aria-label='Search country' />
          <CommandList id={`${id}-list`} style={{ maxHeight: 250 }}>
            <CommandEmpty>No country found.</CommandEmpty>
            <CommandGroup>
              {countries.map(({ code, name }) => (
                <CommandItem
                  className={styles.countryItem}
                  key={code}
                  value={`${name} ${code}`}
                  onSelect={() => {
                    onChange(code);
                    setOpen(false);
                  }}
                >
                  <span>{name}</span>
                  {(value === code || value.toLowerCase() === name.toLowerCase()) && (
                    <Check className={styles.countryCheck} aria-label='Selected' />
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
