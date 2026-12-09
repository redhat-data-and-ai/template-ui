import { describe, expect, it } from 'vitest';
import { Provider } from 'react-redux';
import { render, screen } from '@testing-library/react';
import { createTestStore } from '../test-utils/createTestStore';
import { setFeatures } from '../redux/slices/config';
import type { FeaturesConfig } from '../services/config.service';
import { FeatureGate } from './FeatureGate';

type Feature = React.ComponentProps<typeof FeatureGate>['feature'];

function renderGate(feature: Feature, features: FeaturesConfig | null) {
  const store = createTestStore();
  if (features) store.dispatch(setFeatures(features));
  return render(
    <Provider store={store}>
      <FeatureGate feature={feature} fallback={<span>fallback</span>}>
        <span>gated</span>
      </FeatureGate>
    </Provider>,
  );
}

const baseFeatures: FeaturesConfig = {
  debug_mode_default: false,
  auth_enabled: true,
  memory_enabled: true,
};

describe('FeatureGate', () => {
  it('renders children while features are not loaded', () => {
    renderGate('workflows', null);

    expect(screen.getByText('gated')).toBeInTheDocument();
  });

  it.each<[Feature, Partial<FeaturesConfig>, string]>([
    ['workflows', { temporal_support_enabled: true }, 'gated'],
    ['workflows', { temporal_support_enabled: false }, 'fallback'],
    ['workflows', {}, 'fallback'],
    ['auth', { auth_enabled: false }, 'fallback'],
    ['auth', { auth_enabled: true }, 'gated'],
    ['memory', { memory_enabled: false }, 'fallback'],
    ['debug', {}, 'gated'],
  ])('feature %s with %o renders %s', (feature, overrides, expected) => {
    renderGate(feature, { ...baseFeatures, ...overrides });

    expect(screen.getByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(expected === 'gated' ? 'fallback' : 'gated')).not.toBeInTheDocument();
  });

  it('renders nothing when disabled without a fallback', () => {
    const store = createTestStore();
    store.dispatch(setFeatures({ ...baseFeatures, temporal_support_enabled: false }));
    const { container } = render(
      <Provider store={store}>
        <FeatureGate feature="workflows">
          <span>gated</span>
        </FeatureGate>
      </Provider>,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
