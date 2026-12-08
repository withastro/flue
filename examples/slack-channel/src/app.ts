import { Hono } from 'hono';
import { slack } from './channels/slack.ts';

const app = new Hono();
app.route('/channels/slack', slack);

export default app;
