import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, TextInput, View, type TextInputProps } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api, ApiError, errorMessage } from '@/api/client';
import { AppleMark, GithubMark, GoogleMark, MailMark } from '@/components/brand-marks';
import { FormError, Txt } from '@/components/kit';
import { Orb } from '@/components/orb';
import { PressableScale } from '@/components/pressable-scale';
import { useSession, type SocialProvider } from '@/providers/session';
import { fonts, useTheme } from '@/theme';

const RESEND_AFTER_S = 30;
const OTP_ERRORS: Record<string, string> = {
  INVALID_OTP: "That code isn't right.",
  OTP_EXPIRED: 'That code has expired. Resend a new one.',
  TOO_MANY_ATTEMPTS: 'Too many tries. Resend a new code.',
};

interface SignInMethods {
  google: boolean;
  github?: boolean;
  appleWeb?: boolean;
  email: boolean;
}

type Step = { kind: 'choose' } | { kind: 'email' } | { kind: 'code'; email: string };

export function SignIn() {
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  if (step.kind === 'email') {
    return <EmailStep onBack={() => setStep({ kind: 'choose' })} onSent={(email) => setStep({ kind: 'code', email })} />;
  }
  if (step.kind === 'code') return <CodeStep email={step.email} onBack={() => setStep({ kind: 'email' })} />;
  return <Choose onEmail={() => setStep({ kind: 'email' })} />;
}

function Choose({ onEmail }: { onEmail: () => void }) {
  const { colors } = useTheme();
  const { signInWith } = useSession();
  const [methods, setMethods] = useState<SignInMethods>();
  const [pending, setPending] = useState<SocialProvider | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<SignInMethods>('/v1/sign-in-methods').then(setMethods, () => setMethods({ google: false, email: true }));
  }, []);

  const social = async (provider: SocialProvider) => {
    setPending(provider);
    setError('');
    try {
      await signInWith(provider);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const providers = [
    { id: 'apple', label: 'Continue with Apple', on: methods?.appleWeb, mark: <AppleMark color={colors.ink} /> },
    { id: 'google', label: 'Continue with Google', on: methods?.google, mark: <GoogleMark /> },
    { id: 'github', label: 'Continue with GitHub', on: methods?.github, mark: <GithubMark color={colors.ink} /> },
  ] as const;

  return (
    <Layout
      title="Sign in to Eevee"
      footer={
        <Txt size={12.5} color="muted" style={{ textAlign: 'center' }}>
          By continuing, you agree to our{'\n'}Terms of Service and Privacy Policy.
        </Txt>
      }
    >
      <FormError message={error} />
      {providers.map((p) =>
        // While the list loads all three hold their place; ones the server lacks then go away.
        methods && !p.on ? null : (
          <AuthButton
            key={p.id}
            label={p.label}
            mark={p.mark}
            busy={pending === p.id}
            disabled={!methods || pending !== null}
            onPress={() => void social(p.id)}
          />
        ),
      )}
      <AuthButton label="Continue with email" mark={<MailMark color={colors.ink} />} disabled={pending !== null} onPress={onEmail} />
    </Layout>
  );
}

const EMAIL = /^\S+@\S+\.\S+$/;

function EmailStep({ onBack, onSent }: { onBack: () => void; onSent: (email: string) => void }) {
  const { sendCode } = useSession();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const valid = EMAIL.test(email.trim());

  const submit = async (typed: string) => {
    const address = typed.trim();
    if (!EMAIL.test(address) || busy) return;
    setBusy(true);
    setError('');
    try {
      await sendCode(address);
      onSent(address);
    } catch (err) {
      setError(errorMessage(err, 'Could not send code'));
      setBusy(false);
    }
  };

  return (
    <Layout title="Continue with email" back={<BackPill label="Back" onPress={onBack} />}>
      <AuthField
        accessibilityLabel="Email"
        placeholder="you@example.com"
        keyboardType="email-address"
        textContentType="emailAddress"
        autoComplete="email"
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        returnKeyType="next"
        editable={!busy}
        value={email}
        onChangeText={setEmail}
        onSubmitEditing={(e) => void submit(e.nativeEvent.text)}
      />
      <FormError message={error} />
      <AuthButton ink label="Continue" busy={busy} disabled={!valid || busy} onPress={() => void submit(email)} />
    </Layout>
  );
}

function CodeStep({ email, onBack }: { email: string; onBack: () => void }) {
  const { colors } = useTheme();
  const { sendCode, verifyCode } = useSession();
  const [code, setCode] = useState('');
  const [wait, setWait] = useState(RESEND_AFTER_S);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<ComponentRef<typeof TextInput>>(null);

  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait((s) => s - 1), 1_000);
    return () => clearTimeout(timer);
  }, [wait]);

  const verify = async (otp: string) => {
    if (otp.length !== 6 || busy) return;
    setBusy(true);
    setError('');
    try {
      await verifyCode(email, otp);
    } catch (err) {
      const code = err instanceof ApiError ? (err.code ?? '') : '';
      setError(OTP_ERRORS[code] ?? errorMessage(err));
      setBusy(false);
    }
  };

  const resend = async () => {
    setError('');
    try {
      await sendCode(email);
      setCode('');
      setWait(RESEND_AFTER_S);
    } catch (err) {
      setError(errorMessage(err, 'Could not send code'));
    }
  };

  return (
    <Layout
      title="Enter code"
      sub={email}
      back={<BackPill label="Use another email" onPress={onBack} />}
      footer={
        wait > 0 ? (
          <Txt size={12.5} color="muted" style={{ textAlign: 'center', fontVariant: ['tabular-nums'] }}>
            {`Resend in 00:${String(wait).padStart(2, '0')}`}
          </Txt>
        ) : (
          <Pressable accessibilityRole="button" hitSlop={14} onPress={() => void resend()}>
            <Txt size={13} weight="medium" color="ink" style={{ textAlign: 'center' }}>
              Resend code
            </Txt>
          </Pressable>
        )
      }
    >
      {/* Six boxes over one invisible field, so typing, pasting and code autofill all work. */}
      <Pressable accessible={false} onPress={() => input.current?.focus()} style={{ flexDirection: 'row', gap: 8 }}>
        {Array.from({ length: 6 }, (_, i) => (
          <View
            key={i}
            style={{
              flex: 1,
              height: 52,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 13,
              borderCurve: 'continuous',
              borderWidth: 1,
              borderColor: error ? colors.err : i === Math.min(code.length, 5) ? '#1d72e8' : colors.authFieldBorder,
              backgroundColor: colors.authFieldBg,
            }}
          >
            <Txt size={20} color="ink">
              {code[i] ?? ''}
            </Txt>
          </View>
        ))}
        <TextInput
          ref={input}
          accessibilityLabel="6-digit code"
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          autoComplete="one-time-code"
          autoFocus
          caretHidden
          maxLength={6}
          value={code}
          onChangeText={(text) => {
            const digits = text.replace(/\D/g, '').slice(0, 6);
            setCode(digits);
            setError('');
            void verify(digits);
          }}
          style={{ position: 'absolute', inset: 0, opacity: 0.02, color: 'transparent' }}
        />
      </Pressable>
      <FormError message={error} />
      <AuthButton ink label="Continue" busy={busy} disabled={code.length < 6 || busy} onPress={() => void verify(code)} />
    </Layout>
  );
}

function Layout({ title, sub, children, footer, back }: { title: string; sub?: string; children: ReactNode; footer?: ReactNode; back?: ReactNode }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: colors.authBg }}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: 'center',
          alignItems: 'center',
          paddingHorizontal: 24,
          paddingTop: insets.top + 24,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <View style={{ width: '100%', maxWidth: 360 }}>
          <View style={{ alignItems: 'center', gap: 20, paddingBottom: 36 }}>
            <Orb size={60} />
            <View style={{ alignItems: 'center', gap: 6 }}>
              <Txt size={25} weight="medium" color="ink" accessibilityRole="header" style={{ letterSpacing: -0.5 }}>
                {title}
              </Txt>
              {sub ? <Txt color="muted">{sub}</Txt> : null}
            </View>
          </View>
          <View style={{ gap: 10 }}>{children}</View>
          {footer ? <View style={{ paddingTop: 24 }}>{footer}</View> : null}
          {back ? <View style={{ alignItems: 'center', paddingTop: 24 }}>{back}</View> : null}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function AuthButton({ label, mark, ink, busy, disabled, onPress }: { label: string; mark?: ReactNode; ink?: boolean; busy?: boolean; disabled?: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const color = ink ? colors.sendFg : colors.ink;
  return (
    <PressableScale
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={label}
      accessibilityState={{ disabled: Boolean(disabled), busy: Boolean(busy) }}
      style={{
        height: 50,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 25,
        borderWidth: 1,
        borderColor: ink ? 'transparent' : colors.authFieldBorder,
        backgroundColor: ink ? colors.sendBg : colors.authFieldBg,
        opacity: disabled && !busy ? 0.5 : 1,
      }}
    >
      <View style={{ position: 'absolute', left: 18, top: 0, bottom: 0, width: 20, alignItems: 'center', justifyContent: 'center' }}>
        {busy ? <ActivityIndicator size="small" color={color} /> : mark}
      </View>
      <Txt size={16} weight="medium" style={{ color }}>
        {label}
      </Txt>
    </PressableScale>
  );
}

function AuthField(props: TextInputProps) {
  const { colors } = useTheme();
  return (
    <TextInput
      placeholderTextColor={colors.muted}
      {...props}
      style={{
        height: 50,
        paddingHorizontal: 18,
        borderRadius: 25,
        borderWidth: 1,
        borderColor: colors.authFieldBorder,
        backgroundColor: colors.authFieldBg,
        fontFamily: fonts.regular,
        fontSize: 16,
        color: colors.ink,
      }}
    />
  );
}

function BackPill({ label, onPress }: { label: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <PressableScale
      onPress={onPress}
      hitSlop={8}
      accessibilityLabel={label}
      style={{ height: 34, justifyContent: 'center', paddingHorizontal: 16, borderRadius: 17, backgroundColor: colors.btnBg }}
    >
      <Txt size={14}>{label}</Txt>
    </PressableScale>
  );
}
