import type { AIMessage, Message, ToolMessage } from '@langchain/langgraph-sdk';
import { Label } from '@patternfly/react-core';
import { AlertCircle, CheckCircle, Loader2 } from 'lucide-react';
import { toolCallAppearance } from '../lib/tool-call-appearance';
import { isSubAgentToolCall, extractSubAgentName } from '../types/deep-agent';

type StepStatus = DerivedStep['status'];

const STATUS_ICON: Record<StepStatus, typeof Loader2> = {
  done: CheckCircle,
  error: AlertCircle,
  running: Loader2,
};

const STATUS_COLOR: Record<StepStatus, 'green' | 'red' | 'blue'> = {
  done: 'green',
  error: 'red',
  running: 'blue',
};

interface TaskProgressStepperProps {
  readonly messages: Message[];
  readonly isLoading: boolean;
}

interface DerivedStep {
  id: string;
  name: string;
  status: ReturnType<typeof toolCallAppearance>['state'];
  isSubAgent: boolean;
}

type StepToolCall = NonNullable<AIMessage['tool_calls']>[number] & {
  content?: unknown;
  status?: string;
};

function deriveSteps(messages: Message[]): DerivedStep[] {
  const steps: DerivedStep[] = [];
  const toolResults = new Map<string, ToolMessage>();

  for (const msg of messages) {
    if (msg.type === 'tool' && msg.tool_call_id) {
      toolResults.set(msg.tool_call_id, msg);
    }
  }

  for (const msg of messages) {
    if (msg.type !== 'ai') continue;
    const toolCalls = msg.tool_calls as StepToolCall[] | undefined;
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) continue;

    for (const tc of toolCalls) {
      if (tc.name === 'write_todos') continue;
      const subAgent = isSubAgentToolCall(tc);
      const result = tc.id ? toolResults.get(tc.id) : undefined;
      const { label, state } = toolCallAppearance({
        name: tc.name,
        content: result ? result.content ?? tc.content ?? '' : tc.content,
        status: result?.status ?? tc.status,
      });
      steps.push({
        id: tc.id ?? `step-${steps.length}`,
        name: subAgent ? extractSubAgentName(tc) : label,
        status: state,
        isSubAgent: subAgent,
      });
    }
  }

  return steps;
}

export function TaskProgressStepper({ messages, isLoading }: TaskProgressStepperProps) {
  const steps = deriveSteps(messages);
  if (steps.length === 0) return null;

  return (
    <div className="flex items-center gap-1.5 px-4 py-2 overflow-x-auto">
      {steps.map((step, idx) => {
        const StatusIcon = STATUS_ICON[step.status] ?? Loader2;

        return (
          <div key={step.id} className="flex items-center gap-1.5 shrink-0">
            {idx > 0 && (
              <div className={`w-4 h-px ${step.status === 'done' ? 'bg-green-500/50' : 'bg-border'}`} />
            )}
            <Label
              isCompact
              color={STATUS_COLOR[step.status] ?? 'blue'}
              icon={
                <StatusIcon
                  className={`w-2.5 h-2.5 ${step.status === 'running' ? 'animate-spin' : ''}`}
                />
              }
            >
              <span className={step.isSubAgent ? 'capitalize font-medium' : ''}>
                {step.name}
              </span>
            </Label>
          </div>
        );
      })}
      {isLoading && steps.every((s) => s.status !== 'running') && (
        <div className="flex items-center gap-1.5 shrink-0">
          <div className="w-4 h-px bg-border" />
          <Label isCompact color="blue" icon={<Loader2 className="w-2.5 h-2.5 animate-spin" />}>
            Processing
          </Label>
        </div>
      )}
    </div>
  );
}
