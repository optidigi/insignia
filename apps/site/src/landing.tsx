import { hydrate } from 'preact';
import { Home } from './home';

hydrate(<Home language={document.documentElement.lang} />, document.getElementById('site')!);
