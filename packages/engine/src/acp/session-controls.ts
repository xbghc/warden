import type { ClientConnection, SessionNotification } from '@agentclientprotocol/sdk';
import type { AcpConfigOption, AcpSessionModes } from '@warden/shared';
import type { AcpProfile } from './contracts.js';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const label = (value: unknown, limit = 1_000) => (typeof value === 'string' ? value.slice(0, limit) : undefined);
const identifier = (value: unknown) => (typeof value === 'string' && value && value.length <= 500 ? value : undefined);
const description = (value: unknown) => (typeof value === 'string' ? { description: value.slice(0, 4_000) } : {});

export interface SessionControlState {
  configOptions?: AcpConfigOption[];
  modes?: AcpSessionModes;
  configUpdated: boolean;
  configRevision: number;
  modeRevision: number;
  modeUpdate?: string;
}

export function emptySessionControlState(): SessionControlState {
  return { configUpdated: false, configRevision: 0, modeRevision: 0 };
}

export function configOptions(value: unknown): AcpConfigOption[] {
  if (!Array.isArray(value)) return [];
  const result: AcpConfigOption[] = [];
  const ids = new Set<string>();
  for (const entry of value.slice(0, 100)) {
    if (!object(entry)) continue;
    const id = identifier(entry.id);
    const name = label(entry.name);
    if (!id || name === undefined || ids.has(id)) continue;
    const base = { id, name, ...description(entry.description), ...(typeof entry.category === 'string' ? { category: entry.category.slice(0, 500) } : {}) };
    if (entry.type === 'boolean' && typeof entry.currentValue === 'boolean') {
      result.push({ ...base, type: 'boolean', currentValue: entry.currentValue });
    } else if (entry.type === 'select' && typeof entry.currentValue === 'string' && entry.currentValue.length <= 500 && Array.isArray(entry.options)) {
      const options: Extract<AcpConfigOption, { type: 'select' }>['options'] = [];
      const values = new Set<string>();
      const add = (value: unknown, group?: string) => {
        if (!object(value) || options.length >= 200) return;
        const optionValue = identifier(value.value);
        const optionName = label(value.name);
        if (!optionValue || optionName === undefined || values.has(optionValue)) return;
        options.push({ value: optionValue, name: optionName, ...description(value.description), ...(group === undefined ? {} : { group }) });
        values.add(optionValue);
      };
      for (const option of entry.options.slice(0, 200)) {
        if (object(option) && Array.isArray(option.options) && typeof option.name === 'string') {
          for (const item of option.options.slice(0, 200)) add(item, label(option.name));
        } else add(option);
      }
      result.push({ ...base, type: 'select', currentValue: entry.currentValue, options });
    } else continue;
    ids.add(id);
  }
  return result;
}

export function sessionModes(value: unknown): AcpSessionModes | undefined {
  if (!object(value) || !identifier(value.currentModeId) || !Array.isArray(value.availableModes)) return;
  const availableModes: AcpSessionModes['availableModes'] = [];
  const ids = new Set<string>();
  for (const mode of value.availableModes.slice(0, 100)) {
    if (!object(mode)) continue;
    const id = identifier(mode.id);
    const name = label(mode.name);
    if (!id || name === undefined || ids.has(id)) continue;
    ids.add(id);
    availableModes.push({ id, name, ...description(mode.description) });
  }
  return { currentModeId: value.currentModeId as string, availableModes };
}

export function initSessionControlState(state: SessionControlState, session: unknown) {
  if (!object(session)) return;
  if (Array.isArray(session.configOptions) && !state.configUpdated) {
    state.configOptions = configOptions(session.configOptions);
    delete state.modes;
  } else if (state.configOptions === undefined) {
    state.modes = sessionModes(session.modes);
    if (state.modes && state.modeUpdate !== undefined) state.modes.currentModeId = state.modeUpdate;
  }
}

export function applySessionControlUpdate(state: SessionControlState, notification: SessionNotification) {
  const update = notification.update;
  if (update.sessionUpdate === 'config_option_update') {
    state.configUpdated = true;
    state.configRevision += 1;
    state.configOptions = configOptions(update.configOptions);
    delete state.modes;
  } else if (update.sessionUpdate === 'current_mode_update') {
    state.modeRevision += 1;
    const current = update.currentModeId.slice(0, 500);
    state.modeUpdate = current;
    if (state.configOptions === undefined && state.modes) state.modes.currentModeId = current;
  }
}

export function hasProfileSessionConfig(profile: Pick<AcpProfile, 'mode' | 'model' | 'thoughtLevel' | 'configOptions'>): boolean {
  return (
    profile.mode !== undefined ||
    profile.model !== undefined ||
    profile.thoughtLevel !== undefined ||
    (profile.configOptions !== undefined && Object.keys(profile.configOptions).length > 0)
  );
}

export function requestSetConfigOption(
  connection: ClientConnection,
  sessionId: string,
  state: SessionControlState,
  configId: string,
  value: string | boolean,
): Promise<() => void> {
  return connection.agent
    .request('session/set_config_option', {
      sessionId,
      configId,
      ...(typeof value === 'boolean' ? { type: 'boolean' as const, value } : { value }),
    })
    .then((result) => {
      // Capture at the direct response continuation, before the SDK dispatches following notifications.
      const revision = state.configRevision;
      return () => {
        if (state.configRevision !== revision) return;
        state.configOptions = configOptions(result.configOptions);
        delete state.modes;
      };
    });
}

export function requestSetMode(connection: ClientConnection, sessionId: string, state: SessionControlState, modeId: string): Promise<() => void> {
  return connection.agent.request('session/set_mode', { sessionId, modeId }).then(() => {
    const revision = state.modeRevision;
    return () => {
      if (state.modeRevision === revision && state.configOptions === undefined && state.modes) state.modes.currentModeId = modeId;
    };
  });
}

function availableValues(values: readonly string[]): string {
  return values.length ? values.join(', ') : 'none';
}

function selectByCategory(state: SessionControlState, category: string): Extract<AcpConfigOption, { type: 'select' }> | undefined {
  return state.configOptions?.find((item): item is Extract<AcpConfigOption, { type: 'select' }> => item.type === 'select' && item.category === category);
}

/**
 * Applies session options configured in `warden.acpAgents` in dependency order: mode, model,
 * thought_level (whose available choices can change with the model), then explicit configOptions.
 */
export async function applyProfileSessionConfig(
  profile: Pick<AcpProfile, 'mode' | 'model' | 'thoughtLevel' | 'configOptions'>,
  state: SessionControlState,
  setConfigOption: (configId: string, value: string | boolean) => Promise<() => void>,
  setMode: (modeId: string) => Promise<() => void>,
): Promise<void> {
  if (!hasProfileSessionConfig(profile)) return;
  const setOption = async (configId: string, value: string | boolean) => {
    const apply = await setConfigOption(configId, value);
    apply();
  };

  if (profile.mode !== undefined) {
    if (state.configOptions !== undefined) {
      const option = selectByCategory(state, 'mode');
      if (!option) throw new Error('The agent does not advertise a mode option.');
      if (!option.options.some((item) => item.value === profile.mode))
        throw new Error(`Mode "${profile.mode}" is not offered by the agent (available: ${availableValues(option.options.map((item) => item.value))}).`);
      if (option.currentValue !== profile.mode) await setOption(option.id, profile.mode);
    } else if (state.modes !== undefined) {
      if (!state.modes.availableModes.some((item) => item.id === profile.mode))
        throw new Error(`Mode "${profile.mode}" is not offered by the agent (available: ${availableValues(state.modes.availableModes.map((m) => m.id))}).`);
      if (state.modes.currentModeId !== profile.mode) {
        const apply = await setMode(profile.mode);
        apply();
      }
    } else {
      throw new Error('The agent does not advertise a mode option.');
    }
  }

  if (profile.model !== undefined) {
    const option = selectByCategory(state, 'model');
    if (!option) throw new Error('The agent does not advertise a model option.');
    if (!option.options.some((item) => item.value === profile.model))
      throw new Error(`Model "${profile.model}" is not offered by the agent (available: ${availableValues(option.options.map((item) => item.value))}).`);
    if (option.currentValue !== profile.model) await setOption(option.id, profile.model);
  }

  if (profile.thoughtLevel !== undefined) {
    const option = selectByCategory(state, 'thought_level');
    if (!option) throw new Error('The agent does not advertise a thought_level option.');
    if (!option.options.some((item) => item.value === profile.thoughtLevel))
      throw new Error(
        `Thought level "${profile.thoughtLevel}" is not offered by the agent (available: ${availableValues(option.options.map((item) => item.value))}).`,
      );
    if (option.currentValue !== profile.thoughtLevel) await setOption(option.id, profile.thoughtLevel);
  }

  if (profile.configOptions !== undefined) {
    for (const [configId, value] of Object.entries(profile.configOptions)) {
      const option = state.configOptions?.find((item) => item.id === configId);
      if (!option) throw new Error(`Config option "${configId}" is not offered by the agent.`);
      if (option.type === 'boolean') {
        if (typeof value !== 'boolean') throw new Error(`Config option "${configId}" expects a boolean value.`);
        if (option.currentValue !== value) await setOption(configId, value);
      } else {
        if (typeof value !== 'string' || !option.options.some((item) => item.value === value))
          throw new Error(
            `Value "${String(value)}" is not offered for "${configId}" (available: ${availableValues(option.options.map((item) => item.value))}).`,
          );
        if (option.currentValue !== value) await setOption(configId, value);
      }
    }
  }
}
