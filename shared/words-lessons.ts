// Wordings: the lessons every build and review is told (server/routes/lessons.ts).
import type { Template } from './words-parts.ts';
import { text } from './words-parts.ts';

const lesson = (id: unknown) => `lesson ${text(id, 'unknown')}`;

export const LESSONS_WORDS = {
  lesson_added: { tech: (p) => `${lesson(p.id)} added`, plain: () => 'Lesson added. The engineers and the reviewer are told it from the next task on.' },
  lesson_same: { tech: (p) => `${lesson(p.id)} already has this text and is active`, plain: () => 'That lesson is there already, so nothing was added.' },
  lesson_changed: { tech: (p) => `${lesson(p.id)} changed`, plain: () => 'Lesson changed.' },
  lesson_off: { tech: (p) => `${lesson(p.id)} set inactive`, plain: () => 'Lesson turned off. It is kept, and nobody is told it now.' },
  lesson_on: { tech: (p) => `${lesson(p.id)} set active`, plain: () => 'Lesson turned on.' },
  lesson_unchanged: { tech: (p) => `${lesson(p.id)} already has that text and state`, plain: () => 'That is saved already, so nothing was changed.' },
  lesson_no_text: { tech: () => 'lesson refused: text is missing, not a string or empty', plain: () => 'Write what they should be told. Nothing was changed.' },
  lesson_too_long: { tech: () => 'lesson refused: text is longer than 300 characters', plain: () => 'A lesson can have at most 300 characters. Make it shorter. Nothing was changed.' },
  lesson_bad_active: { tech: () => 'lesson refused: active is not true or false', plain: () => 'VibMngr could not read whether the lesson should be on or off. Nothing was changed.' },
  refusal_lesson_gone: { tech: () => 'request refused: no lesson has this id', plain: () => 'This lesson is not there any more. Nothing was changed.' },
} satisfies Record<string, Template>;
