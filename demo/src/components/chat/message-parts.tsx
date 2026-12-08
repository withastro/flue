import type { ToolCallState } from '@flue/react';
import { Brain, ChevronRight, CloudSun, Database } from 'lucide-react';
import { useState } from 'react';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import { Spinner } from '@/components/ui/spinner';
import type { Part } from '@/lib/parts';
import { cn } from '@/lib/utils';
import { Markdown } from './markdown';
import { describeToolCall } from './tool-display';
import { useSmoothedText } from './use-smoothed-text';

function StreamingCaret() {
	return (
		<span className="ml-0.5 inline-block h-4 w-[2px] translate-y-0.5 animate-pulse bg-foreground align-middle" />
	);
}

function TextPart({ text, streaming }: { text: string; streaming: boolean }) {
	const shown = useSmoothedText(text, streaming);
	return (
		<Bubble variant="ghost">
			<BubbleContent>
				<Markdown>{shown}</Markdown>
				{streaming || shown.length < text.length ? <StreamingCaret /> : null}
			</BubbleContent>
		</Bubble>
	);
}

/**
 * Rendered only when "show thinking" is on. Streams the live reasoning text
 * (kept open so it's visible as it arrives); once done it stays as a collapsible
 * "Reasoning" disclosure.
 */
function ReasoningPart({ text, streaming }: { text: string; streaming: boolean }) {
	const [open, setOpen] = useState(true);
	const shown = useSmoothedText(text, streaming);
	return (
		<Collapsible open={open} onOpenChange={setOpen} className="my-1">
			<Marker asChild className="text-muted-foreground hover:text-foreground">
				<CollapsibleTrigger className="cursor-pointer">
					<MarkerIcon>
						<ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
					</MarkerIcon>
					<MarkerIcon>
						<Brain className="size-3.5" />
					</MarkerIcon>
					<MarkerContent className={cn(streaming && 'shimmer')}>
						{streaming ? 'Thinking…' : 'Reasoning'}
					</MarkerContent>
				</CollapsibleTrigger>
			</Marker>
			<CollapsibleContent>
				<div className="mt-1.5 border-l-2 border-border pl-3 text-sm text-muted-foreground">
					<Markdown>{shown}</Markdown>
					{streaming || shown.length < text.length ? <StreamingCaret /> : null}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

/** The tool result's text, or the output the running tool has published so far. */
function toolOutput(tool: ToolCallState): string | undefined {
	if (tool.result) {
		return tool.result.content
			.map((block) => (block.type === 'text' ? block.text : `[image ${block.mimeType}]`))
			.join('');
	}
	return tool.output;
}

function ToolPart({ tool }: { tool: ToolCallState }) {
	const [open, setOpen] = useState(false);
	const running = tool.status !== 'done';
	const errored = tool.result?.isError === true;
	const { icon: Icon, summary } = describeToolCall(tool);
	const output = toolOutput(tool);
	return (
		<Collapsible open={open} onOpenChange={setOpen} className="my-1.5">
			<Marker asChild variant="border" className={cn(errored && 'text-destructive')}>
				<CollapsibleTrigger className="cursor-pointer">
					<MarkerIcon>
						<ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
					</MarkerIcon>
					<MarkerIcon>{running ? <Spinner /> : <Icon className="size-3.5" />}</MarkerIcon>
					<MarkerContent className={cn('min-w-0', running && 'shimmer')}>{summary}</MarkerContent>
					{running ? (
						<span className="ml-auto text-xs text-muted-foreground">running…</span>
					) : errored ? (
						<span className="ml-auto text-xs text-destructive">error</span>
					) : null}
				</CollapsibleTrigger>
			</Marker>
			<CollapsibleContent>
				<div className="mt-1.5 space-y-2 rounded-md border border-border bg-muted/30 p-2.5 text-xs">
					<ToolPayload label="Input" value={tool.args} />
					{output !== undefined ? (
						<ToolPayload label={errored ? 'Error' : 'Output'} value={output} />
					) : null}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

/** The weather-card convention streamed by the react-chat `helper` agent. */
interface WeatherData {
	city: string;
	status: 'loading' | 'loaded';
	tempC?: number;
	condition?: string;
}

function readWeatherData(data: unknown): WeatherData | undefined {
	if (typeof data !== 'object' || data === null) return undefined;
	const value = data as Record<string, unknown>;
	if (typeof value.city !== 'string') return undefined;
	if (value.status !== 'loading' && value.status !== 'loaded') return undefined;
	return {
		city: value.city,
		status: value.status,
		...(typeof value.tempC === 'number' ? { tempC: value.tempC } : {}),
		...(typeof value.condition === 'string' ? { condition: value.condition } : {}),
	};
}

function WeatherCard({ weather }: { weather: WeatherData }) {
	const loading = weather.status === 'loading';
	return (
		<div
			data-testid="weather-card"
			className="my-1.5 flex w-fit min-w-52 items-center gap-3 rounded-lg border border-border bg-muted/30 p-3"
		>
			<CloudSun className={cn('size-8 text-muted-foreground', loading && 'animate-pulse')} />
			<div className="min-w-0">
				<div className="text-sm font-medium">{weather.city}</div>
				{loading ? (
					<div className="text-xs text-muted-foreground shimmer">Checking the weather…</div>
				) : (
					<div className="text-xs text-muted-foreground">
						{weather.tempC}°C · {weather.condition}
					</div>
				)}
			</div>
		</div>
	);
}

/**
 * Data messages are agent-defined (`useDataWriter`): a name plus a payload. The
 * demo special-cases the weather card its helper agent streams; anything else
 * renders as a generic named-data disclosure so pointing the demo at an
 * arbitrary agent still shows what arrived.
 */
export function DataPart({ name, data }: { name: string; data: unknown }) {
	if (name === 'weather') {
		const weather = readWeatherData(data);
		if (weather) return <WeatherCard weather={weather} />;
	}
	return (
		<div className="my-1.5 w-fit rounded-md border border-border bg-muted/30 p-2.5 text-xs">
			<div className="mb-1 flex items-center gap-1.5 font-medium text-muted-foreground">
				<Database className="size-3.5" />
				{name}
			</div>
			<pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[0.78rem] leading-relaxed">
				{JSON.stringify(data, null, 2)}
			</pre>
		</div>
	);
}

function ToolPayload({ label, value }: { label: string; value: unknown }) {
	const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
	return (
		<div>
			<div className="mb-1 font-medium text-muted-foreground">{label}</div>
			<pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[0.78rem] leading-relaxed">
				{text}
			</pre>
		</div>
	);
}

export function MessagePart({ part }: { part: Part }) {
	switch (part.type) {
		case 'text':
			return <TextPart text={part.text} streaming={part.streaming} />;
		case 'reasoning':
			return <ReasoningPart text={part.text} streaming={part.streaming} />;
		case 'tool':
			return <ToolPart tool={part.tool} />;
	}
}
