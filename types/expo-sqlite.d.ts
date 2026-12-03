// Lets the expo-sqlite entry point compile without installing Expo and React
// Native. Apps that import @opencampingdb/places/expo-sqlite bring the real modules.
declare module "expo-sqlite" {
  export const openDatabaseAsync: unknown;
}
declare module "expo-asset" {
  export const Asset: unknown;
}
