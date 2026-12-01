// @ts-nocheck
import React, { Component, ErrorInfo, ReactNode } from 'react';
import { AlertCircle, RotateCcw } from 'lucide-react';
import { recoverStaleDeployment } from '../utils/deploymentRecovery';

interface Props {
  children?: ReactNode;
  resetKey?: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class GlobalErrorBoundary extends React.Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
  }

  public componentDidUpdate(previousProps: Props) {
    if (this.state.hasError && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-brand-bg flex items-center justify-center p-6">
          <section className="w-full max-w-lg rounded-3xl border border-brand-border bg-brand-surface p-8 text-center shadow-2xl">
            <div className="mx-auto mb-2 flex h-16 w-16 items-center justify-center rounded-full border border-brand-accent/20 bg-brand-accent/10 text-brand-accent">
              <AlertCircle size={32} />
            </div>
            
            <div className="space-y-2">
              <h2 className="text-xl font-bold tracking-tight text-brand-text">We’re restoring this screen</h2>
              <p className="text-sm font-medium text-brand-text-secondary">
                Your account and progress are safe. Please try again in a moment.
              </p>
            </div>
            <button
              onClick={async () => {
                this.setState({ hasError: false, error: null });
                if (!await recoverStaleDeployment("boundary")) window.location.reload();
              }}
              className="mx-auto mt-6 flex items-center gap-2 rounded-full bg-brand-accent px-6 py-3 text-white"
            >
              <RotateCcw size={16} />
              <span className="uppercase text-xs tracking-widest font-bold">Try again</span>
            </button>
          </section>
        </div>
      );
    }

    return this.props.children;
  }
}
