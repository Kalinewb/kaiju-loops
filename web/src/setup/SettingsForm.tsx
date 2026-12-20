// "All settings": every section of one kind's settings on one page. It edits the same settings as the wizard, with the
// same controls and the same checks (fields.tsx). UX: related things share a box (Law of Common Region), in small groups.
import { useId } from 'react';
import { SETUP } from '../../../shared/setup-schema.ts';
import { FieldList, useSettings } from './fields.tsx';
import type { SettingsProps } from './fields.tsx';

export function SettingsForm(props: SettingsProps) {
  const settings = useSettings(props);
  const id = useId();
  const { sections, fields } = SETUP[props.kind];
  return (
    <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); settings.flush(fields); }}>
      <p className="text-mut">Each change is saved as you make it.</p>
      {sections.map((section) => {
        const own = fields.filter((f) => f.section === section.id);
        if (!own.some((f) => settings.shown(f))) return null;
        return (
          <section key={section.id} aria-labelledby={`${id}-${section.id}`} className="box space-y-4 p-4">
            <h2 id={`${id}-${section.id}`} className="text-lg">{section.title}</h2>
            <FieldList fields={own} all={fields} settings={settings} />
          </section>
        );
      })}
    </form>
  );
}
