// Lets the expo entry point compile without installing Expo and React
// Native. Apps that import @opencampingdb/places/expo bring the real module.
declare module "expo-file-system" {
  export const File: unknown;
  export const Directory: unknown;
  export const Paths: unknown;
}
