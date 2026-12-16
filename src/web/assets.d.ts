/** The dashboard's style, as text: imported `with { type: "text" }`, and served as it is. */
declare module "*.css" {
  const text: string;
  export default text;
}
