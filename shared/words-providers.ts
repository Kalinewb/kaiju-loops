// Wordings: AI providers.
import { tierWord } from './setup-schema.ts';
import type { Template } from './words-parts.ts';
import { text, count, plural } from './words-parts.ts';

export const PROVIDERS_WORDS = {
  // A provider's check threw instead of answering. tech: detail (the error's own text).
  provider_check_failed: {
    tech: (p) => `provider check threw${p.detail ? `: ${text(p.detail, '')}` : ''}`,
    plain: () => 'This provider could not be checked.',
  },
  // The Loops screen's provider list. tech: machines.  plain: machines.
  provider_connected: {
    tech: (p) => `provider ready on ${plural(count(p.machines) ?? 0, 'machine', 'machines')}`,
    plain: (p) => `Connected on ${plural(count(p.machines) ?? 0, 'machine', 'machines')}.`,
  },
  provider_not_connected: {
    tech: () => 'provider not ready: no machine reports it ok',
    plain: () => 'Not connected: no machine has it ready.',
  },
  // The same list's state of an openai-compat provider, which needs a key and not a machine's check.
  provider_key_ready: { tech: () => 'openai-compat provider has an address and a saved key', plain: () => 'Connected: its key is saved on this server.' },
  provider_needs_key: { tech: () => 'openai-compat provider is not ready: it needs an address and a saved key', plain: () => 'Not connected: save its key to connect it.' },
  provider_needs_address: { tech: () => 'openai-compat provider is not ready: a key is saved, but base_url is empty', plain: () => 'Not connected: its key is saved, but it has no address. Add the address under "Change or remove".' },
  provider_needs_model: { tech: () => 'openai-compat provider has an address and a saved key, but no usable listed model', plain: () => 'Its key is saved, but it has no model yet, so it cannot do any work. Add one under "Models".' },
  provider_list_keys_unreadable: { tech: () => 'secrets.json in the data folder could not be read, so no provider key can be used', plain: () => 'The file with the saved keys could not be read, so its key cannot be used. Ask whoever set up VibMngr to check the file secrets.json in its data folder.' },
  provider_list_keys_damaged: { tech: () => 'secrets.json in the data folder is not in the documented form, so this provider key cannot be used', plain: () => 'The file with the saved keys is damaged, so its key cannot be used. Ask whoever set up VibMngr to repair or remove the file secrets.json in its data folder, then save your keys again.' },
  // Saving and removing an AI provider's key. No wording here takes a parameter, so none can ever quote a key.
  provider_key_saved: { tech: () => 'provider key saved in the secrets file, not in the database', plain: () => 'Key saved. It is kept only on this server, never in the database.' },
  provider_key_removed: { tech: () => 'no provider key is kept for this provider in the secrets file now', plain: () => 'Key removed.' },
  // Adding an OpenAI-compatible address. tech: name.  plain: name. No wording takes the address, so none can quote a key in it.
  provider_added: {
    tech: (p) => `openai-compat provider ${text(p.name, 'with no name')} added; no key is saved for it`,
    plain: (p) => `Added ${text(p.name, 'the AI provider')}. Save its key to connect it.`,
  },
  provider_connect_no_name: { tech: () => 'provider connect refused: name is missing, not text, blank, longer than 60 characters or more than one line', plain: () => 'There is no usable name here, so nothing was added. Give it a name of up to 60 characters, on one line.' },
  provider_connect_bad_address: { tech: () => 'provider connect refused: base_url is not an http or https address of at most 500 characters with no user, password, query, fragment or space', plain: () => 'This address cannot be used, so nothing was added. Give an address that starts with http:// or https:// and holds no key or password. Leave out spaces and anything from a question mark or a # sign on.' },
  provider_connect_same_address: { tech: () => 'provider connect refused: a provider with this base_url exists already', plain: () => 'This address has been added already, so nothing was changed.' },
  provider_key_no_provider: { tech: () => 'provider key refused: no provider has this id', plain: () => 'This AI provider is not in VibMngr any more, so nothing was changed. Reload the page.' },
  provider_key_not_needed: { tech: () => 'provider key refused: only an openai-compat provider takes a key; a command-line provider signs in on its machine', plain: () => 'This AI provider takes no key here: it signs in on the machine that runs it. Nothing was changed.' },
  provider_key_empty: { tech: () => 'provider key refused: api_key is missing, not text, blank or longer than 4096 characters', plain: () => 'There is no usable key here, so nothing was changed. Paste the key from your AI provider: it can be up to 4096 characters long.' },
  // The secrets file stopped a save or a removal. No wording takes a parameter, so none can quote the file, a key or a folder.
  provider_keys_unreadable: { tech: () => 'provider key change refused: secrets.json in the data folder could not be read', plain: () => 'The file with the saved keys could not be read, so nothing was changed. Ask whoever set up VibMngr to check the file secrets.json in its data folder.' },
  provider_keys_damaged: { tech: () => 'provider key change refused: secrets.json is not JSON or not in the expected form', plain: () => 'The file with the saved keys is damaged, so nothing was changed. Ask whoever set up VibMngr to repair or remove the file secrets.json in its data folder, then save your keys again.' },
  provider_keys_not_saved: { tech: () => 'provider key change failed: secrets.json or its folder could not be written', plain: () => 'The key file could not be written, so nothing was changed. Check that the server has free space and may write in its data folder, then try again.' },
  // Correcting or removing an AI provider that was added by its address. No wording takes the address or a key.
  // tech: name, addressChanged, hasKey.  plain: name, addressChanged, hasKey. hasKey undefined: not known, as the keys file cannot be used.
  provider_changed: {
    tech: (p) => `openai-compat provider ${text(p.name, 'with no name')} changed; address ${p.addressChanged ? 'changed' : 'unchanged'}; ${p.hasKey === undefined ? 'whether a key is saved is not known, because secrets.json could not be used' : p.hasKey ? 'a key is saved for it' : 'no key is saved for it'}`,
    plain: (p) => {
      const changed = `Changed ${text(p.name, 'the AI provider')}.`;
      if (!p.addressChanged) return changed;
      if (p.hasKey === undefined) return `${changed} The file with the saved keys could not be used, so it is not known whether a saved key is sent to the new address.`;
      return p.hasKey ? `${changed} Its saved key is sent to the new address from now on.` : changed;
    },
  },
  provider_change_same: { tech: () => 'provider change left nothing to do: the same name and base_url are stored already', plain: () => 'That is saved already, so nothing was changed.' },
  // tech: name, keyRemoved.  plain: name, keyRemoved.
  provider_removed: {
    tech: (p) => `openai-compat provider ${text(p.name, 'with no name')} removed; ${p.keyRemoved ? 'its key was removed from the secrets file, and an undo does not bring it back' : 'no key was saved for it'}`,
    plain: (p) => `Removed ${text(p.name, 'the AI provider')}.${p.keyRemoved ? ' Its key was removed too: after an Undo, save the key again.' : ''}`,
  },
  provider_change_no_name: { tech: () => 'provider change refused: name is not text, blank, longer than 60 characters or more than one line', plain: () => 'There is no usable name here, so nothing was changed.' },
  provider_change_bad_address: { tech: () => 'provider change refused: base_url is not an http or https address of at most 500 characters with no user, password, query, fragment or space', plain: () => 'This address cannot be used: it has to start with http:// or https://, with no key, password, space, question mark or # sign in it, so nothing was changed.' },
  provider_change_nothing: { tech: () => 'provider change refused: the body has neither name nor base_url', plain: () => 'No new name or address was sent, so nothing was changed.' },
  provider_change_not_here: { tech: () => 'provider change refused: only an openai-compat provider is changed or removed here', plain: () => 'This AI provider is set up on the machine itself, so it cannot be changed or removed here.' },
  // tech: name, count (the people who use it; 0 when only an open job names it).  plain: name, count.
  provider_in_use: {
    tech: (p) => {
      const n = count(p.count) ?? 0;
      return `provider removal refused: ${text(p.name, 'the provider')} ${n > 0 ? `is the provider of ${plural(n, 'person', 'people')}` : 'is named by a queued or leased job'}`;
    },
    plain: (p) => {
      const n = count(p.count) ?? 0;
      return n > 0
        ? `${text(p.name, 'This AI provider')} is used by ${plural(n, 'person', 'people')}, so it was not removed. Give them another AI provider on the project's Team page first.`
        : `${text(p.name, 'This AI provider')} is being used right now, so it was not removed. Try again when that work is done.`;
    },
  },
  // tech: name.  plain: name.
  provider_has_history: {
    tech: (p) => `provider removal refused: model runs or attempts are recorded for ${text(p.name, 'the provider')}`,
    plain: (p) => `${text(p.name, 'This AI provider')} has done work that Insights still counts, so it stays in the list. Remove its key if it should not be used any more.`,
  },
  // Saving the list of an openai-compat provider's models. No wording takes a parameter.
  provider_models_saved: { tech: () => 'provider model list saved', plain: () => 'Models saved.' },
  provider_models_same: { tech: () => 'provider model list unchanged: the same list is stored already', plain: () => 'These models are already saved, so nothing was changed.' },
  provider_models_not_needed: { tech: () => 'provider models refused: only an openai-compat provider takes a model list', plain: () => 'This AI provider brings its own models, so nothing was changed.' },
  provider_models_bad: {
    tech: () => 'provider models refused: models must be a list of at most 20 entries, each with a one-line id of 1 to 200 characters used once, a tier of small, standard or strong, and an optional one-line label of at most 60 characters',
    plain: () => `Each model needs a name and a strength (${tierWord('small')}, ${tierWord('standard')} or ${tierWord('strong')}), and a name only once. Nothing was changed.`,
  },
} satisfies Record<string, Template>;

/** The reasons the routes that save and remove an AI provider's key refuse or fail. */
export const PROVIDER_KEY_REFUSAL_CODES = ['provider_key_no_provider', 'provider_key_not_needed', 'provider_key_empty', 'provider_keys_unreadable', 'provider_keys_damaged', 'provider_keys_not_saved'] as const satisfies readonly (keyof typeof PROVIDERS_WORDS)[];
/** The reasons the route that adds an OpenAI-compatible address refuses. */
export const PROVIDER_CONNECT_REFUSAL_CODES = ['provider_connect_no_name', 'provider_connect_bad_address', 'provider_connect_same_address'] as const satisfies readonly (keyof typeof PROVIDERS_WORDS)[];
/** The reasons the routes that correct and remove an AI provider refuse (besides the unknown id and the taken address). */
export const PROVIDER_CHANGE_REFUSAL_CODES = ['provider_change_no_name', 'provider_change_bad_address', 'provider_change_nothing', 'provider_change_not_here', 'provider_in_use', 'provider_has_history'] as const satisfies readonly (keyof typeof PROVIDERS_WORDS)[];
