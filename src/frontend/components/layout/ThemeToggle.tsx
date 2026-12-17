import { Button } from '@patternfly/react-core';
import { Moon, Sun } from 'lucide-react';
import { useAppDispatch, useAppSelector } from '../../redux/hooks';
import { selectTheme, toggleTheme } from '../../redux/slices/userSettings';

export function ThemeToggle() {
  const dispatch = useAppDispatch();
  const theme = useAppSelector(selectTheme);
  const isDark = theme === 'dark';
  const label = isDark ? 'Switch to light mode' : 'Switch to dark mode';
  const Icon = isDark ? Sun : Moon;

  return (
    <Button
      variant="plain"
      size="sm"
      className="!p-1.5 text-muted-foreground"
      onClick={() => dispatch(toggleTheme())}
      aria-label={label}
      title={label}
    >
      <Icon className="w-4 h-4" aria-hidden="true" />
    </Button>
  );
}
