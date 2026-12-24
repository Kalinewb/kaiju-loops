// "All settings": every section of one kind's settings on one page. It edits the same settings as the wizard, with the
// same controls and the same checks (fields.tsx). A screen may draw something of its own after the form.
// UX: related things share a box (Law of Common Region), in small groups.
import { useId } from 'react';
import type { ReactNode } from 'react';
import { SETUP } from '../../../shared/setup-schema.ts';
import { FieldList, useSettings } from './fields.tsx';
import type { Settings, SettingsProps } from './fields.tsx';

interface FormProps extends SettingsProps {
  /** Drawn after the form, outside it. It is given the settings, to apply what is still being typed and to wait for saves. */
  below?: (settings: Settings) => ReactNode;
}

export function SettingsForm({ below, ...props }: FormProps) {
  const settings = useSettings(props);
  const id = useId();
  const { sections, fields } = SETUP[props.kind];
  return (
    <>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); settings.flush(fields); }}>
        <p className="text-mut">Each change is saved as you make it.</p>
        {sections.map((section) => {
          const own = fields.filter((f) => f.section === section.id);
          if (!own.some((f) => settings.shown(f))) return null;
          return (
            <section key={section.id} aria-labelledby={`${id}-${section.id}`} className="box space-y-4 p-4">
              <h2 id={`${id}-${section.id}`} className="text-lg">{section.title}</h2>
              <FieldList fields={own} settings={settings} />
            </section>
          );
        })}
      </form>
      {below?.(settings)}
    </>
  );
}
