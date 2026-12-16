import { coreMethods, electronMethods, eventTopics } from '@relaydock/protocol';

export const CALL_CHANNEL = 'relaydock:call';
export const EVENT_CHANNEL = 'relaydock:event';
export const desktopMethods = electronMethods;
export const allowedMethods = [...coreMethods, ...desktopMethods] as const;
export const allowedEventTopics = eventTopics;