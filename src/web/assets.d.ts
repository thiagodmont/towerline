/** The dashboard's style, as text: imported `with { type: "text" }`, and served as it is. */
declare module "*.css" {
  const text: string;
  export default text;
}

/** A font of the dashboard: imported `with { type: "file" }`, its path (in the binary, once built). */
declare module "*.woff2" {
  const path: string;
  export default path;
}

/** The fonts' licence, as text: imported `with { type: "text" }`. */
declare module "*.txt" {
  const text: string;
  export default text;
}

/** The dashboard's icon, as text: imported `with { type: "text" }`. */
declare module "*.svg" {
  const text: string;
  export default text;
}
