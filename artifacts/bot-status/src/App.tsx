import { Route, Switch } from "wouter";
import HomePage from "./pages/Home";
import PollerPage from "./pages/Poller";
import NotFound from "./pages/not-found";

export default function App() {
  return (
    <Switch>
      <Route path="/" component={HomePage} />
      <Route path="/poller" component={PollerPage} />
      <Route component={NotFound} />
    </Switch>
  );
}
