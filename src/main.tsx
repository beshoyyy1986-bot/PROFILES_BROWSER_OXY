import { createRoot } from "react-dom/client";
import { BrowzriAdmin } from "./BrowzriAdmin";
import { BrowzriTool } from "./BrowzriTool";
import "./browzri.css";

// صفحة منفصلة: "/" للمستخدم و"/admin" للأدمن. عند الدمج في موقعك استورد المكوّنين واربطهم بالراوتر بتاعك.
const isAdmin = location.pathname.startsWith("/admin");
createRoot(document.getElementById("root")!).render(isAdmin ? <BrowzriAdmin /> : <BrowzriTool />);
