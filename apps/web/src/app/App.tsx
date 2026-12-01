/** The application shell: the router, sign-in and the signed-in layout. Pages come from `routes.tsx`. */
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import "../theme.css";
import "./app.css";
import { routes } from "./routes.tsx";

// Made once, outside React, as react-router asks: the router owns the address bar.
const router = createBrowserRouter(routes);

export function App() {
  return <RouterProvider router={router} />;
}
