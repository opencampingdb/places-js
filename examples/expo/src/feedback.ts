import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import { randomUUID } from "expo-crypto";
import { createFeedbackClient } from "@opencampingdb/feedback";

type FeedbackClient = ReturnType<typeof createFeedbackClient>;

/**
 * Sending is on only when the developer sets their own intake address and app
 * key, either as EXPO_PUBLIC_FEEDBACK_ENDPOINT and EXPO_PUBLIC_FEEDBACK_APP_KEY
 * or as `feedbackEndpoint` and `feedbackAppKey` under `extra` in app.json.
 * This example never ships a key.
 */
function settings(): { endpoint: string; appKey: string } | null {
  const extra = (Constants.expoConfig?.extra ?? {}) as { feedbackEndpoint?: unknown; feedbackAppKey?: unknown };
  const endpoint = process.env.EXPO_PUBLIC_FEEDBACK_ENDPOINT || (typeof extra.feedbackEndpoint === "string" ? extra.feedbackEndpoint : "");
  const appKey = process.env.EXPO_PUBLIC_FEEDBACK_APP_KEY || (typeof extra.feedbackAppKey === "string" ? extra.feedbackAppKey : "");
  if (!endpoint.startsWith("https://") || appKey.trim() === "") return null;
  return { endpoint, appKey };
}

let client: FeedbackClient | null | undefined;

/** The one feedback client for the app, or null when sending is off. */
export function feedbackClient(): FeedbackClient | null {
  if (client === undefined) {
    const found = settings();
    client = found
      ? createFeedbackClient({
          endpoint: found.endpoint,
          appKey: found.appKey,
          appVersion: Constants.expoConfig?.version ?? "1.0.0",
          storage: AsyncStorage,
          // Hermes has no crypto.randomUUID, so use a native one for the device id and send keys.
          randomUUID,
        })
      : null;
  }
  return client;
}

/** Today as YYYY-MM-DD, on the phone's clock. */
export function today(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
